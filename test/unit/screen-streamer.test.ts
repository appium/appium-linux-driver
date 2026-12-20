import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {HelperClient, HelperRequestError, ScreenStreamer, StreamUnavailableError} from '../../lib/helper/index.js';
import type {ScreenStreamRequest, StreamedUnit, StreamerProcess} from '../../lib/helper/index.js';
import {ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';

const REQUEST: ScreenStreamRequest = {
  area: {x: 0, y: 0, width: 1280, height: 800},
  video: {codec: 'jpeg', fps: 15, quality: 80, scale: 100},
};

/** Stands in for the streamer process: answers the requests, and sends notifications when the test says so */
class FakeProcess implements StreamerProcess {
  readonly requests: [string, Record<string, unknown> | undefined][] = [];
  protocol = 1;
  startFails: Error | null = null;
  capabilities: Record<string, unknown> = {};
  stopped = 0;
  private readonly notifications = new Set<(n: {method: string; params?: Record<string, unknown>}) => void>();
  private readonly exits = new Set<(e: Error) => void>();

  async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.requests.push([method, params]);
    if (method === 'version') {
      return {protocol: this.protocol} as T;
    }
    if (method === 'capabilities') {
      return this.capabilities as T;
    }
    if (method === 'start') {
      if (this.startFails) {
        throw this.startFails;
      }
      const audio = params?.audio ? {audio: {sampleRate: 44100, channels: 1}} : {};
      return {width: 1280, height: 800, source: 'mutter', ...audio} as T;
    }
    return {} as T;
  }

  onNotification(listener: (n: {method: string; params?: Record<string, unknown>}) => void): () => void {
    this.notifications.add(listener);
    return () => this.notifications.delete(listener);
  }

  onExit(listener: (e: Error) => void): () => void {
    this.exits.add(listener);
    return () => this.exits.delete(listener);
  }

  async stop(): Promise<void> {
    this.stopped++;
  }

  /** The id that the driver gave the stream */
  get stream(): string {
    return String(this.requests.find(([m]) => m === 'start')?.[1]?.stream);
  }

  notify(method: string, params: Record<string, unknown>): void {
    for (const listener of this.notifications) {
      listener({method, params});
    }
  }

  exit(error: Error): void {
    for (const listener of this.exits) {
      listener(error);
    }
  }
}

function handlers() {
  const units: StreamedUnit[] = [];
  const formats: {width: number; height: number}[] = [];
  const ended: string[] = [];
  return {
    units,
    formats,
    ended,
    handlers: {
      onUnit: (u: StreamedUnit) => units.push(u),
      onFormat: (f: {track: string; width: number; height: number}) => formats.push(f),
      onEnded: (reason: string) => ended.push(reason),
    },
  };
}

describe('ScreenStreamer', () => {
  it('checks the protocol, asks for the stream with an id of its own, and gives what the streamer says of it', async () => {
    const process = new FakeProcess();
    const {handlers: h} = handlers();
    const handle = await new ScreenStreamer(() => process).open(REQUEST, h);
    assert.deepEqual(handle.info, {width: 1280, height: 800, source: 'mutter'});
    assert.deepEqual(
      process.requests.map(([m]) => m),
      ['version', 'start'],
    );
    assert.deepEqual(process.requests[1][1], {stream: process.stream, ...REQUEST});
    assert.ok(process.stream.length > 8);
  });

  it('asks to update a streamer that is too old for video, which still makes pictures', async () => {
    const process = new FakeProcess();
    const streamer = new ScreenStreamer(() => process);
    const video = {...REQUEST, video: {codec: 'h264' as const, fps: 30}};
    await assert.rejects(
      streamer.open(video, handlers().handlers),
      (e) => e instanceof StreamUnavailableError && /update or rebuild/.test(e.message),
    );
    await streamer.open(REQUEST, handlers().handlers);
    // What a 1.0.0 streamer answers
    process.capabilities = {video: {codecs: ['jpeg'], maxFps: 60}, source: 'mutter', unavailable: null};
    assert.match((await streamer.getStreamSupport()).unavailable ?? '', /too old for video/);
    process.protocol = 2;
    await streamer.open(video, handlers().handlers);
  });

  it('gives an audio track with a streamer of protocol 3 only', async () => {
    const process = new FakeProcess();
    process.protocol = 2;
    const streamer = new ScreenStreamer(() => process);
    const request: ScreenStreamRequest = {...REQUEST, video: {codec: 'h264', fps: 30}, audio: {codec: 'aac'}};
    await assert.rejects(streamer.open(request, handlers().handlers), /protocol 2, this needs 3/);
    const h264 = {encoder: 'OpenH264 2.6.0', maxWidth: 3840, maxHeight: 2160};
    // What a streamer of protocol 2 answers
    process.capabilities = {video: {h264}, audio: false, source: 'mutter'};
    assert.match((await streamer.getStreamSupport()).audioUnavailable ?? '', /too old for audio/);

    process.protocol = 3;
    const handle = await streamer.open(request, handlers().handlers);
    assert.deepEqual(handle.info.audio, {sampleRate: 44100, channels: 1});
    process.capabilities = {video: {h264}, audio: null, audioUnavailable: 'FDK AAC is not installed', source: 'mutter'};
    assert.deepEqual(await streamer.getStreamSupport(), {
      h264,
      unavailable: null,
      audioUnavailable: 'FDK AAC is not installed',
    });
    process.capabilities = {video: {h264}, audio: {codecs: ['aac']}, source: 'mutter'};
    assert.equal((await streamer.getStreamSupport()).audioUnavailable, null);
  });

  it('passes on the units, the sizes and the end of its stream, and no other', async () => {
    const process = new FakeProcess();
    const {units, formats, ended, handlers: h} = handlers();
    await new ScreenStreamer(() => process).open(REQUEST, h);
    process.notify('unit', {stream: process.stream, track: 'jpeg', seq: 4, ts: 2500, key: true, data: '/9g='});
    process.notify('unit', {stream: 'another', track: 'jpeg', seq: 9, ts: 1, key: true, data: '/9g='});
    process.notify('format', {stream: process.stream, track: 'jpeg', width: 640, height: 480});
    process.notify('ended', {stream: process.stream, reason: 'the compositor closed the stream'});
    process.notify('unit', {stream: process.stream, track: 'jpeg', seq: 5, ts: 3000, key: true, data: '/9g='});
    assert.deepEqual(
      units.map((u) => [u.track, u.seq, u.ts, u.key, [...u.data]]),
      [['jpeg', 4, 2500, true, [0xff, 0xd8]]],
    );
    assert.deepEqual(
      formats.map((f) => [f.width, f.height]),
      [[640, 480]],
    );
    assert.deepEqual(ended, ['the compositor closed the stream']);
  });

  it('tells the end when the streamer exits, once', async () => {
    const process = new FakeProcess();
    const {ended, handlers: h} = handlers();
    await new ScreenStreamer(() => process).open(REQUEST, h);
    process.exit(new Error('The streamer exited unexpectedly (code 1, signal null)'));
    process.notify('ended', {stream: process.stream, reason: 'too late'});
    assert.deepEqual(ended, ['The streamer exited unexpectedly (code 1, signal null)']);
  });

  it('pauses, goes on and stops the stream and the process', async () => {
    const process = new FakeProcess();
    const {ended, handlers: h} = handlers();
    const handle = await new ScreenStreamer(() => process).open(REQUEST, h);
    await handle.setActive(false);
    await handle.setActive(true);
    await handle.stop();
    await handle.stop();
    assert.deepEqual(
      process.requests.slice(2).map(([m, p]) => [m, p?.paused]),
      [
        ['pause', true],
        ['pause', false],
        ['stop', undefined],
      ],
    );
    assert.equal(process.stopped, 2, 'the process is stopped each time, which is harmless');
    assert.deepEqual(ended, [], 'a stop that the driver asked for is not an end');
  });

  it('is unavailable when the streamer is not installed', async () => {
    await assert.rejects(new ScreenStreamer(() => null).open(REQUEST, handlers().handlers), StreamUnavailableError);
  });

  it('is unavailable when the streamer is too old, and stops it', async () => {
    const process = new FakeProcess();
    process.protocol = 0;
    await assert.rejects(new ScreenStreamer(() => process).open(REQUEST, handlers().handlers), /protocol/);
    assert.equal(process.stopped, 1);
  });

  it('is unavailable, with the reason, when the streamer cannot stream here', async () => {
    const process = new FakeProcess();
    process.startFails = new HelperRequestError('KWin does not offer zkde_screencast_unstable_v1', ERROR_UNAVAILABLE);
    const error = await new ScreenStreamer(() => process).open(REQUEST, handlers().handlers).then(
      () => null,
      (e: Error) => e,
    );
    assert.ok(error instanceof StreamUnavailableError);
    assert.match(error.message, /zkde_screencast_unstable_v1/);
    assert.equal(process.stopped, 1, 'the process does not stay');
  });
});

describe('HelperClient notifications', () => {
  const log = {debug() {}, info() {}, warn() {}, error() {}} as any;
  const script = (body: string) => ['-e', body];

  it('tells the messages without an id to those who listen, and answers the requests as before', async () => {
    const client = HelperClient.start(
      process.execPath,
      log,
      script(`
        process.stdin.on('data', (d) => {
          const {id} = JSON.parse(String(d).split('\\n')[0]);
          console.log(JSON.stringify({method: 'unit', params: {n: 1}}));
          console.log(JSON.stringify({id, result: {pong: true}}));
        });
      `),
      'streamer',
    );
    const seen: unknown[] = [];
    client.onNotification((n) => seen.push(n));
    assert.deepEqual(await client.request('ping'), {pong: true});
    assert.deepEqual(seen, [{method: 'unit', params: {n: 1}}]);
    await client.stop();
  });

  it('tells the exit that nobody asked for, by the name that the process has, and not a stop', async () => {
    const client = HelperClient.start(
      process.execPath,
      log,
      script('setTimeout(() => process.exit(3), 50)'),
      'streamer',
    );
    const exited = new Promise<Error>((resolve) => client.onExit(resolve));
    assert.match((await exited).message, /The streamer exited unexpectedly \(code 3/);

    const stopped = HelperClient.start(process.execPath, log, script('setTimeout(() => {}, 5000)'), 'streamer');
    let told = false;
    stopped.onExit(() => (told = true));
    await stopped.stop();
    assert.equal(told, false);
  });
});
