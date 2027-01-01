import assert from 'node:assert/strict';
import {afterEach, describe, it} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';

import type {BiDiEvent} from '@appium/types';
import {errors} from 'appium/driver.js';
import {ConditionUnmetError, waitForCondition, withTimeout} from 'asyncbox';

import type {LinuxDriver} from '../../lib/driver.js';
import {ScreenStreamer, StreamUnavailableError} from '../../lib/helper/index.js';
import type {ScreenStreamHandle, ScreenStreamHandlers, ScreenStreamRequest} from '../../lib/helper/index.js';
import {JPEG_PROTOCOL} from '../../lib/helper/protocol.js';
import {PollingFeed, readJpegSize} from '../../lib/streams/polling-feed.js';
import {getDelivery} from '../../lib/streams/stream.js';
import {createFakeJpeg} from '../helpers/fake-helper.js';
import type {FakeHelper} from '../helpers/fake-helper.js';
import {createDriver, createHelper} from '../helpers/mouse-session.js';

// The pictures that the stream drops have to be collected before the memory is read
v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc') as () => void;

const MODULE = 'appium:mediaStream';

interface Setup {
  driver: LinuxDriver;
  helper: FakeHelper;
  events: BiDiEvent[];
  /** The events of one kind, such as `units` */
  filterEvents(name: string): BiDiEvent[];
}

const drivers: LinuxDriver[] = [];

/** A driver whose BiDi client is subscribed to the module, if `subscribed`, and records the events that reach it */
function setup(subscribed = true): Setup {
  const helper = createHelper();
  const driver = createDriver(helper);
  driver.log.debug = () => {};
  // No streamer here, whatever is built on this machine: the stream takes screenshots
  driver.streamer = new ScreenStreamer(() => null);
  driver.bidiEventSubs = subscribed ? {[MODULE]: ['']} : {};
  const events: BiDiEvent[] = [];
  driver.eventEmitter.on('bidiEvent', (event: BiDiEvent) => events.push(event));
  drivers.push(driver);
  return {driver, helper, events, filterEvents: (name) => events.filter((e) => e.method === `${MODULE}.${name}`)};
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  await waitForCondition(condition, {waitMs: timeoutMs, intervalMs: 5, error: `timed out waiting for ${what}`});
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('linux: startMediaStream', () => {
  afterEach(async () => {
    await Promise.all(drivers.splice(0).map((d) => d.streams.stopAll()));
  });

  it('declares the BiDi events of the module', async () => {
    const {LinuxDriver} = await import('../../lib/driver.js');
    assert.deepEqual(Object.keys(LinuxDriver.newBidiEvents?.[MODULE] ?? {}), [
      'started',
      'formatChanged',
      'units',
      'ended',
    ]);
  });

  it('starts with the defaults, takes the size from the first picture and announces the stream', async () => {
    const {driver, helper, filterEvents} = setup();
    helper.takeJpeg = () => createFakeJpeg(1280, 720);
    const info = await driver.linuxStartMediaStream();
    assert.deepEqual(
      {...info, streamId: undefined},
      {
        streamId: undefined,
        kind: 'jpeg',
        tracks: ['jpeg'],
        codec: 'jpeg',
        event: MODULE,
        capture: 'screenshots',
        width: 1280,
        height: 720,
      },
    );
    assert.deepEqual(helper.screenshots[0], {format: 'jpeg', quality: 80, scale: 100});
    assert.deepEqual(filterEvents('started')[0].params, {...info});
  });

  it('sends the pictures as droppable units with a number each', async () => {
    const {driver, helper, filterEvents} = setup();
    let n = 0;
    helper.takeJpeg = () => createFakeJpeg(640, 480, n++);
    const {streamId} = await driver.linuxStartMediaStream('jpeg', 30);
    await waitFor(() => filterEvents('units').length >= 3, 'three units');
    const [first, second] = filterEvents('units');
    assert.equal(first.params?.streamId, streamId);
    assert.equal(first.params?.dropped, 0);
    assert.deepEqual(first.delivery, {policy: 'droppable'});
    assert.deepEqual(
      first.params?.units.map((u: any) => [u.track, u.seq, u.key]),
      [['jpeg', 0, true]],
    );
    assert.equal(second.params?.units[0].seq, 1);
    assert.deepEqual(Buffer.from(first.params?.units[0].data, 'base64'), createFakeJpeg(640, 480, 0));
  });

  it('passes the options to the helper and takes the area of a display', async () => {
    const {driver, helper} = setup();
    helper.displays = [
      {
        id: 'DP-2',
        name: 'DP-2',
        rect: {x: 2048, y: 0, width: 1280, height: 720},
        pixelWidth: 1280,
        pixelHeight: 720,
        scale: 1,
        primary: true,
      },
    ];
    await driver.linuxStartMediaStream('jpeg', 2, 40, 50, 'DP-2');
    assert.deepEqual(helper.screenshots[0], {
      area: {x: 2048, y: 0, width: 1280, height: 720},
      format: 'jpeg',
      quality: 40,
      scale: 50,
    });
  });

  it('does not take pictures while nobody is subscribed to the units', async () => {
    const {driver, helper, filterEvents} = setup(false);
    await driver.linuxStartMediaStream('jpeg', 30);
    await pause(150);
    assert.equal(helper.screenshots.length, 1, 'only the first picture, which proves that the screen can be taken');
    assert.equal(filterEvents('units').length, 0);
  });

  it('does not repeat a picture that has not changed, until the idle heartbeat is due', async () => {
    const {driver, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 30, undefined, undefined, undefined, 300);
    await pause(200);
    assert.equal(filterEvents('units').length, 1);
    await waitFor(() => filterEvents('units').length >= 2, 'the heartbeat');
    assert.deepEqual(
      filterEvents('units').map((e) => e.params?.units[0].seq),
      [0, 1],
    );
  });

  it('sends nothing for a screen that does not change when the heartbeat is off', async () => {
    const {driver, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 30, undefined, undefined, undefined, 0);
    await pause(200);
    assert.equal(filterEvents('units').length, 1);
  });

  it('sends the picture again to a client that subscribes later', async () => {
    const {driver, helper, filterEvents} = setup(false);
    await driver.linuxStartMediaStream('jpeg', 30, undefined, undefined, undefined, 0);
    await pause(100);
    driver.bidiEventSubs = {[MODULE]: ['']};
    await waitFor(() => filterEvents('units').length === 1, 'the unit for the new client');
    assert.ok(helper.screenshots.length >= 2);
  });

  it('tells the clients the size with the first picture, as the Android drivers do, and when it changes', async () => {
    const {driver, helper, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 30);
    assert.deepEqual(
      {...filterEvents('formatChanged')[0].params, streamId: undefined},
      {streamId: undefined, width: 640, height: 480},
    );
    helper.takeJpeg = () => createFakeJpeg(480, 640);
    await waitFor(() => filterEvents('formatChanged').length === 2, 'the new format');
    assert.deepEqual(
      {...filterEvents('formatChanged')[1].params, streamId: undefined},
      {streamId: undefined, width: 480, height: 640},
    );
  });

  it('reports the units that the client skipped in the next one', async () => {
    const {driver, helper, filterEvents, events} = setup();
    let n = 0;
    helper.takeJpeg = () => createFakeJpeg(640, 480, n++);
    await driver.linuxStartMediaStream('jpeg', 30);
    await waitFor(() => events.length > 1, 'a unit');
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'dropping', dropped: 4});
    const before = filterEvents('units').length;
    await waitFor(() => filterEvents('units').length > before, 'the next unit');
    assert.equal(filterEvents('units')[before].params?.dropped, 4);
    assert.equal(filterEvents('units')[before + 1]?.params?.dropped ?? 0, 0);
  });

  it('neither takes pictures nor sends any for a subscription that is for one context only', async () => {
    const {driver, helper, filterEvents} = setup();
    driver.bidiEventSubs = {[MODULE]: ['webview-1']}; // the units have no context, so they do not reach it
    await driver.linuxStartMediaStream('jpeg', 30);
    await pause(150);
    assert.equal(helper.screenshots.length, 1, 'only the first picture, which proves that the screen can be taken');
    assert.equal(filterEvents('units').length, 0);
    assert.equal(filterEvents('started').length, 0);
  });

  it('counts a subscription for all contexts among others, and one to the whole module', async () => {
    const {driver, helper, filterEvents} = setup();
    driver.bidiEventSubs = {[MODULE]: ['webview-1', '']};
    await driver.linuxStartMediaStream('jpeg', 30, undefined, undefined, undefined, 0);
    await waitFor(() => filterEvents('units').length === 1, 'the unit');
    driver.bidiEventSubs = {[`${MODULE}.units`]: ['']};
    await pause(100);
    assert.ok(helper.screenshots.length > 2, 'the pictures go on for a subscription to the event alone');
  });

  it('slows the loop down while Appium skips the units, also when a picture takes longer than the interval', async () => {
    const {driver, helper} = setup();
    helper.delayMs = 100; // six times the interval of 60 pictures per second
    await driver.linuxStartMediaStream('jpeg', 60, undefined, undefined, undefined, 0);
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'dropping', dropped: 1});
    const before = helper.screenshots.length;
    await pause(1300);
    // A cycle is at least four times a picture, 400 ms: about three pictures, not the ten that it would be
    assert.ok(helper.screenshots.length - before <= 4, String(helper.screenshots.length - before));
  });

  it('probes with the unchanged picture now and then while Appium skips the units, and stops after it recovered', async () => {
    const {driver, helper, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 60, undefined, undefined, undefined, 0);
    await pause(100);
    assert.equal(filterEvents('units').length, 1);
    const picture = helper.screenshots.length;
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'dropping', dropped: 2});
    // Appium learns that the client reads again from a unit that it is offered, and the last one may have been skipped
    await waitFor(() => filterEvents('units').length >= 2, 'the probe', 4000);
    assert.equal(filterEvents('units').length, 2, 'one probe, not one picture per tick');
    assert.ok(helper.screenshots.length > picture);
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'recovered', dropped: 2});
    await pause(150);
    const settled = filterEvents('units').length;
    await pause(150);
    assert.equal(filterEvents('units').length, settled, 'an unchanged picture is not sent when nobody misses it');
  });

  it('does not keep the pictures that it has taken', async () => {
    const {driver, helper} = setup();
    // The recorder keeps what is sent, which would be what this looks for
    driver.eventEmitter.removeAllListeners('bidiEvent');
    let n = 0;
    helper.takeJpeg = () => Buffer.concat([createFakeJpeg(640, 480, n++), Buffer.alloc(512 * 1024)]);
    const collect = () => {
      collectGarbage();
      return process.memoryUsage().arrayBuffers;
    };
    const before = collect();
    const {streamId} = await driver.linuxStartMediaStream('jpeg', 60);
    await waitFor(() => helper.screenshots.length >= 60, 'sixty pictures', 10_000);
    await driver.linuxStopMediaStream(streamId);
    // Sixty pictures of half a megabyte are 30 MB, which a stream that keeps them until it ends would hold.
    // The backing stores are freed after the collection, so collect until the memory settles.
    const limit = 10 * 1024 * 1024;
    let held = 0;
    await waitForCondition(() => (held = collect() - before) < limit, {waitMs: 2000, intervalMs: 100}).catch((e) => {
      if (!ConditionUnmetError.is(e)) {
        throw e;
      }
    });
    assert.ok(held < limit, `${Math.round(held / 1024 / 1024)} MB of pictures are still held`);
  });

  it('reports the units that were skipped once, however often Appium repeats the count of the episode', async () => {
    const {driver, helper, filterEvents} = setup();
    let n = 0;
    helper.takeJpeg = () => createFakeJpeg(640, 480, n++);
    await driver.linuxStartMediaStream('jpeg', 30);
    await waitFor(() => filterEvents('units').length > 0, 'a unit');
    const emit = (state: string, dropped: number) =>
      driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state, dropped});
    const before = filterEvents('units').length;
    emit('dropping', 3);
    emit('recovered', 3);
    await waitFor(() => filterEvents('units').length >= before + 3, 'three more units');
    const reported = filterEvents('units')
      .slice(before)
      .map((e) => e.params?.dropped);
    assert.equal(
      reported.reduce((sum, d) => sum + d, 0),
      3,
      JSON.stringify(reported),
    );
  });

  it('stops at once, although a picture is still being taken', async () => {
    const {driver, helper, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 30);
    helper.takeJpeg = () => {
      throw new Error('unused');
    };
    let release: (b: Buffer) => void = () => {};
    const hung = new Promise<Buffer>((resolve) => (release = resolve));
    Object.assign(driver, {
      helper: {screenshotJpeg: async () => await hung},
    });
    await pause(80); // the loop is waiting for a picture that does not come
    await withTimeout(driver.streams.stopAll(), 500, 'the stop waited for the picture');
    assert.equal(filterEvents('ended').length, 1);
    release(createFakeJpeg());
  });

  it('answers a start that the end of the session overtakes with no such driver', async () => {
    const {driver, helper} = setup();
    helper.delayMs = 50;
    const starting = driver.linuxStartMediaStream();
    await pause(10);
    await driver.streams.stopAll();
    await assert.rejects(starting, errors.NoSuchDriverError);
  });

  it('lowers more pictures per second than 60 to 60, as the Android drivers do', async () => {
    const {driver, helper} = setup();
    await driver.linuxStartMediaStream('jpeg', 120);
    await pause(200);
    // 60 per second is one picture per 16.7 ms: far fewer than 120 per second would take, whatever the fake costs
    assert.ok(helper.screenshots.length <= 20, String(helper.screenshots.length));
  });

  it('refuses a stream while another runs, and allows one after it was stopped', async () => {
    const {driver, filterEvents} = setup();
    const {streamId} = await driver.linuxStartMediaStream();
    await assert.rejects(driver.linuxStartMediaStream(), errors.InvalidArgumentError);
    await driver.linuxStopMediaStream(streamId);
    assert.deepEqual(filterEvents('ended')[0].params, {streamId, reason: 'stopped'});
    const next = await driver.linuxStartMediaStream();
    assert.notEqual(next.streamId, streamId);
  });

  it('lets two starts at once through only once', async () => {
    const {driver} = setup();
    const results = await Promise.allSettled([driver.linuxStartMediaStream(), driver.linuxStartMediaStream()]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  });

  it('stops a stream again without error, but not an id that it does not know', async () => {
    const {driver} = setup();
    const {streamId} = await driver.linuxStartMediaStream();
    await driver.linuxStopMediaStream(streamId);
    await driver.linuxStopMediaStream(streamId);
    await assert.rejects(driver.linuxStopMediaStream('nope'), /Unknown media stream id/);
  });

  it('ends the streams with the session', async () => {
    const {driver, filterEvents} = setup();
    const {streamId} = await driver.linuxStartMediaStream();
    await driver.streams.stopAll();
    assert.deepEqual(filterEvents('ended')[0].params, {streamId, reason: 'session ended'});
    await assert.rejects(driver.linuxStartMediaStream(), errors.NoSuchDriverError);
  });

  it('survives a picture that fails, and ends after repeated failures', async () => {
    const {driver, helper, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 30);
    let calls = 0;
    helper.takeJpeg = () => {
      // The compositor has a glitch, then recovers
      if (calls++ < 2) {
        throw new Error('glitch');
      }
      return createFakeJpeg(640, 480, 9);
    };
    await waitFor(() => filterEvents('units').length >= 2, 'a unit after the glitch');
    assert.equal(filterEvents('ended').length, 0);

    helper.takeJpeg = () => {
      throw new Error('the screen is gone');
    };
    await waitFor(() => filterEvents('ended').length === 1, 'the end');
    assert.match(String(filterEvents('ended')[0].params?.reason), /^error: .*the screen is gone/);
  });

  it('does not keep a stream whose first picture failed', async () => {
    const {driver, helper} = setup();
    helper.takeJpeg = () => {
      throw new Error('no way');
    };
    await assert.rejects(driver.linuxStartMediaStream(), /no way/);
    helper.takeJpeg = () => createFakeJpeg();
    await driver.linuxStartMediaStream();
  });

  it('refuses options that are invalid before it touches the screen', async () => {
    const {driver, helper} = setup();
    const bad: [string, ...unknown[]][] = [
      ['movie'],
      ['video', 5, 80, 100, undefined, 1000, 'hevc'],
      ['video', 5, 80, 100, undefined, 1000, 'h264', 0],
      ['video', 5, 80, 100, undefined, 1000, 'h264', 4_000_000, -1],
      ['video', 5, 80, 100, undefined, 1000, 'h264', 4_000_000, 1001],
      ['jpeg', 0],
      ['jpeg', 0.5],
      ['jpeg', 1.5],
      ['jpeg', '5'],
      ['jpeg', 5, 0],
      ['jpeg', 5, 101],
      ['jpeg', 5, 80, 0],
      ['jpeg', 5, 80, 101],
      ['jpeg', 5, 80, 100, undefined, 99],
      ['jpeg', 5, 80, 100, undefined, 60_001],
      ['jpeg', 5, 80, 100, undefined, -1],
    ];
    for (const args of bad) {
      await assert.rejects(
        (driver.linuxStartMediaStream as (...a: unknown[]) => Promise<unknown>).apply(driver, args),
        errors.InvalidArgumentError,
        JSON.stringify(args),
      );
    }
    assert.equal(helper.screenshots.length, 0);
  });

  it('says what fps may be, without the limit of the implementation', async () => {
    const {driver} = setup();
    await assert.rejects(
      driver.linuxStartMediaStream('jpeg', 0),
      /'fps' must be a positive integer, and more than 60 is lowered to 60, got '0'/,
    );
  });

  it('refuses a display that does not exist, and lists the ones that do', async () => {
    const {driver, helper} = setup();
    helper.displays = [];
    await assert.rejects(driver.linuxStartMediaStream('jpeg', 5, 80, 100, 'HDMI-9'), /There is no display 'HDMI-9'/);
  });

  it('needs a helper that speaks JPEG', async () => {
    const {driver, helper} = setup();
    helper.protocol = JPEG_PROTOCOL - 1;
    await assert.rejects(driver.linuxStartMediaStream(), errors.UnsupportedOperationError);
  });

  it('is a command that clients can call by name', async () => {
    const {LinuxDriver} = await import('../../lib/driver.js');
    const map = LinuxDriver.executeMethodMap as Record<string, {command: string; params: unknown}>;
    assert.equal(map['linux: startMediaStream'].command, 'linuxStartMediaStream');
    assert.deepEqual(map['linux: stopMediaStream'].params, {required: ['streamId']});
  });
});

const DISPLAY = {
  id: 'DP-1',
  name: 'DP-1',
  rect: {x: 0, y: 0, width: 2560, height: 1600},
  pixelWidth: 2560,
  pixelHeight: 1600,
  scale: 1,
  primary: true,
};

/** Stands in for the streamer: records what it is asked, and lets the test make the units that the compositor would */
class FakeStreamer {
  opened: ScreenStreamRequest[] = [];
  handlers: ScreenStreamHandlers | null = null;
  active: boolean[] = [];
  stops = 0;
  keyFrameRequests = 0;
  failWith: Error | null = null;
  /** When set, `open` waits for it */
  gate: Promise<void> | null = null;

  async open(request: ScreenStreamRequest, handlers: ScreenStreamHandlers): Promise<ScreenStreamHandle> {
    this.opened.push(request);
    await this.gate;
    if (this.failWith) {
      throw this.failWith;
    }
    this.handlers = handlers;
    return {
      info: {
        width: 2560,
        height: 1600,
        source: 'kwin',
        ...(request.audio ? {audio: {sampleRate: 44100, channels: 1}} : {}),
      },
      stop: async () => {
        this.stops++;
      },
      setActive: async (active) => {
        this.active.push(active);
      },
      requestKeyFrame: async () => {
        this.keyFrameRequests++;
      },
    };
  }

  /** A piece of video, whose first byte tells it from the others */
  makeVideoUnit(first: number, key = false): void {
    this.handlers?.onUnit({track: 'video', seq: 0, ts: first * 1000, key, data: Buffer.from([first])});
  }

  /** A frame of sound, whose first byte tells it from the others */
  makeAudioUnit(first: number): void {
    this.handlers?.onUnit({track: 'audio', seq: 0, ts: first * 1000, key: true, data: Buffer.from([first])});
  }

  /** The compositor makes a picture: the first byte tells it from the others */
  unit(first: number, ts = 0): void {
    this.handlers?.onUnit({track: 'jpeg', seq: 0, ts, key: true, data: Buffer.from([0xff, 0xd8, first])});
  }
}

function setupStreamer(subscribed = true) {
  const context = setup(subscribed);
  const streamer = new FakeStreamer();
  context.driver.streamer = streamer as unknown as ScreenStreamer;
  context.helper.displays = [DISPLAY];
  return {...context, streamer};
}

describe('linux: startMediaStream with the stream of the compositor', () => {
  afterEach(async () => {
    await Promise.all(drivers.splice(0).map((d) => d.streams.stopAll()));
  });

  it('uses the streamer, for the area of all displays, and says so', async () => {
    const {driver, helper, streamer, filterEvents} = setupStreamer();
    helper.displays = [DISPLAY, {...DISPLAY, id: 'DP-2', rect: {x: 2560, y: 0, width: 1280, height: 720}}];
    const info = await driver.linuxStartMediaStream('jpeg', undefined, 40, 50);
    assert.equal(info.capture, 'pipewire');
    assert.deepEqual(streamer.opened, [
      {area: {x: 0, y: 0, width: 3840, height: 1600}, video: {codec: 'jpeg', fps: 15, quality: 40, scale: 50}},
    ]);
    assert.equal(helper.screenshots.length, 0, 'no screenshot is taken');
    assert.equal(filterEvents('started')[0].params?.capture, 'pipewire');
  });

  it('streams the area of the display that was asked for', async () => {
    const {driver, streamer} = setupStreamer();
    await driver.linuxStartMediaStream('jpeg', 30, undefined, undefined, 'DP-1');
    assert.deepEqual(streamer.opened[0].area, DISPLAY.rect);
    assert.equal(streamer.opened[0].video.fps, 30);
  });

  it('numbers the units of the compositor and sends them, with the size of the first picture', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    await driver.linuxStartMediaStream('jpeg', 30, undefined, undefined, undefined, 0);
    streamer.unit(1, 1000);
    streamer.unit(2, 2000);
    const units = filterEvents('units');
    assert.deepEqual(
      units.map((e) => [e.params?.units[0].seq, e.params?.units[0].ts, e.params?.units[0].track]),
      [
        [0, 1000, 'jpeg'],
        [1, 2000, 'jpeg'],
      ],
    );
    assert.deepEqual(
      filterEvents('formatChanged').map((e) => [e.params?.width, e.params?.height]),
      [[2560, 1600]],
    );
  });

  it('tells the clients when the compositor changes the size', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    await driver.linuxStartMediaStream();
    streamer.handlers?.onFormat({track: 'jpeg', width: 2560, height: 1600}); // the size that it started with
    streamer.handlers?.onFormat({track: 'jpeg', width: 1280, height: 800});
    assert.deepEqual(
      filterEvents('formatChanged').map((e) => [e.params?.width, e.params?.height]),
      [
        [2560, 1600],
        [1280, 800],
      ],
    );
  });

  it('does not send a picture that equals the last one, but sends the last one again after the heartbeat', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    await driver.linuxStartMediaStream('jpeg', undefined, undefined, undefined, undefined, 200);
    streamer.unit(1);
    streamer.unit(1);
    assert.equal(filterEvents('units').length, 1);
    await waitFor(() => filterEvents('units').length === 2, 'the heartbeat');
    assert.deepEqual(
      filterEvents('units').map((e) => e.params?.units[0].seq),
      [0, 1],
    );
  });

  it('sends the last picture to a client that subscribes after it, though the screen does not change', async () => {
    const {driver, streamer, filterEvents} = setupStreamer(false);
    await driver.linuxStartMediaStream('jpeg', undefined, undefined, undefined, undefined, 0);
    streamer.unit(7);
    assert.equal(filterEvents('units').length, 0, 'nobody receives it yet');
    driver.bidiEventSubs = {[MODULE]: ['']};
    await waitFor(() => filterEvents('units').length === 1, 'the picture for the new client');
  });

  it('pauses the stream of the compositor while nobody receives it', async () => {
    const {driver, streamer} = setupStreamer(false);
    await driver.linuxStartMediaStream();
    assert.deepEqual(streamer.active, [false], 'nobody receives it from the start');
    driver.bidiEventSubs = {[MODULE]: ['']};
    await waitFor(() => streamer.active.length === 2, 'it goes on');
    driver.bidiEventSubs = {};
    await waitFor(() => streamer.active.length === 3, 'it is paused again');
    assert.deepEqual(streamer.active, [false, true, false]);
  });

  it('offers fewer pictures while Appium skips the units', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    await driver.linuxStartMediaStream('jpeg', 15, undefined, undefined, undefined, 0);
    streamer.unit(1);
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'dropping', dropped: 1});
    // Four intervals of 67 ms hold the pictures back, whatever they are
    for (let i = 2; i < 8; i++) {
      streamer.unit(i);
    }
    assert.equal(filterEvents('units').length, 1);
  });

  it('sends the last picture again with a time that goes on from the picture, on the clock of the compositor', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    await driver.linuxStartMediaStream('jpeg', undefined, undefined, undefined, undefined, 100);
    streamer.unit(1, 5_000_000);
    await waitFor(() => filterEvents('units').length === 2, 'the heartbeat');
    const [first, again] = filterEvents('units').map((e) => e.params?.units[0].ts as number);
    assert.equal(first, 5_000_000);
    assert.ok(again >= first + 90_000 && again < first + 2_000_000, `${again}`);
  });

  it('pauses the streamer while Appium skips the units, probes with one picture a second, and goes on when it recovers', async () => {
    const {driver, streamer} = setupStreamer();
    await driver.linuxStartMediaStream();
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'dropping', dropped: 1});
    await waitFor(() => streamer.active.at(-1) === false, 'the streamer to be paused', 1500);
    // A probe runs it again, and the first picture of it pauses it
    await waitFor(() => streamer.active.at(-1) === true, 'the probe', 1500);
    streamer.unit(1);
    await waitFor(() => streamer.active.at(-1) === false, 'the streamer to be paused after the picture of the probe');
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'recovered', dropped: 0});
    await waitFor(() => streamer.active.at(-1) === true, 'the streamer to run again');
    const count = streamer.active.length;
    await pause(1200);
    assert.equal(streamer.active.length, count, 'it is not paused again');
  });

  it('stops the stream that the streamer has opened after the session ended while it opened', async () => {
    const {driver, streamer} = setupStreamer();
    let open!: () => void;
    streamer.gate = new Promise((resolve) => (open = resolve));
    const starting = driver.linuxStartMediaStream();
    await waitFor(() => streamer.opened.length === 1, 'the streamer to be asked');
    await driver.streams.stopAll();
    open();
    await assert.rejects(starting);
    assert.equal(streamer.stops, 1, 'the stream that opened late is stopped');
  });

  it('ends the stream when the compositor ends it, and allows another', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    const {streamId} = await driver.linuxStartMediaStream();
    streamer.handlers?.onEnded('the compositor closed the stream');
    assert.deepEqual(filterEvents('ended')[0].params, {streamId, reason: 'the compositor closed the stream'});
    await waitFor(() => streamer.stops === 1, 'the streamer to be stopped');
    streamer.unit(1); // a late unit of the ended stream is of no interest
    assert.equal(filterEvents('units').length, 0);
    await driver.linuxStartMediaStream();
  });

  it('stops the streamer with the stream and with the session', async () => {
    const {driver, streamer} = setupStreamer();
    const {streamId} = await driver.linuxStartMediaStream();
    await driver.linuxStopMediaStream(streamId);
    assert.equal(streamer.stops, 1);
    await driver.linuxStartMediaStream();
    await driver.streams.stopAll();
    assert.equal(streamer.stops, 2);
  });

  it('takes screenshots when the streamer cannot stream here', async () => {
    const {driver, helper, streamer} = setupStreamer();
    streamer.failWith = new StreamUnavailableError('KWin does not offer zkde_screencast_unstable_v1');
    const info = await driver.linuxStartMediaStream();
    assert.equal(info.capture, 'screenshots');
    assert.equal(streamer.opened.length, 1);
    assert.equal(helper.screenshots.length >= 1, true);
  });

  it('takes screenshots when the session cannot tell the displays', async () => {
    const {driver, streamer, helper} = setupStreamer();
    helper.displays = []; // a session that lists no display
    const info = await driver.linuxStartMediaStream();
    assert.equal(info.capture, 'screenshots');
    assert.equal(streamer.opened.length, 0);
  });

  it('fails if the first screenshot fails too, when the streamer cannot stream', async () => {
    const {driver, helper, streamer} = setupStreamer();
    streamer.failWith = new StreamUnavailableError('no way');
    helper.takeJpeg = () => {
      throw new Error('no screen');
    };
    await assert.rejects(driver.linuxStartMediaStream(), /no screen/);
  });

  it('refuses an unknown display before it starts anything', async () => {
    const {driver, streamer} = setupStreamer();
    await assert.rejects(driver.linuxStartMediaStream('jpeg', 15, 80, 100, 'HDMI-9'), /There is no display/);
    assert.equal(streamer.opened.length, 0);
  });
});

describe('the delivery of the units of each track', () => {
  it('lets a slow client skip a picture, and any unit of a video only up to its keyframes, but never a unit of audio', () => {
    assert.deepEqual(getDelivery({track: 'jpeg', key: true}, 's'), {policy: 'droppable'});
    assert.deepEqual(getDelivery({track: 'video', key: false}, 's'), {
      policy: 'droppable',
      chain: 's:video',
      syncPoint: false,
    });
    assert.deepEqual(getDelivery({track: 'video', key: true}, 's'), {
      policy: 'droppable',
      chain: 's:video',
      syncPoint: true,
    });
    assert.deepEqual(getDelivery({track: 'audio', key: true}, 's'), {policy: 'reliable'});
  });
});

describe('linux: startMediaStream with video', () => {
  afterEach(async () => {
    await Promise.all(drivers.splice(0).map((d) => d.streams.stopAll()));
  });

  /** Starts a video stream whose units are not batched, unless a batch is asked for */
  function startVideo(driver: LinuxDriver, batchMs = 0, bitrate?: number, audio?: boolean) {
    return driver.linuxStartMediaStream(
      'video',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      bitrate,
      batchMs,
      audio,
    );
  }

  /** @returns The first byte of each unit of each `units` event */
  function readBatches(filterEvents: Setup['filterEvents']): number[][] {
    return filterEvents('units').map((e) =>
      (e.params as {units: {data: string}[]}).units.map((u) => Buffer.from(u.data, 'base64')[0]),
    );
  }

  it('asks the streamer for H.264 and describes the stream, with no format until it changes', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    const info = await startVideo(driver);
    assert.deepEqual([info.kind, info.tracks, info.codec, info.capture], ['video', ['video'], 'h264', 'pipewire']);
    // No bitrate: the streamer chooses it by the size of the pictures
    assert.deepEqual(streamer.opened[0].video, {codec: 'h264', fps: 30, bitrate: undefined, scale: 100});
    streamer.handlers?.onFormat({track: 'video', width: 2560, height: 1600});
    assert.equal(filterEvents('formatChanged').length, 0);
    streamer.handlers?.onFormat({track: 'video', width: 1280, height: 800});
    assert.equal(filterEvents('formatChanged')[0].params?.width, 1280);
  });

  it('adds an audio track when asked, and describes it', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    const info = await startVideo(driver, 0, undefined, true);
    assert.deepEqual(info.tracks, ['video', 'audio']);
    assert.deepEqual(info.audio, {sampleRate: 44100, channels: 1});
    assert.deepEqual(streamer.opened[0].audio, {codec: 'aac'});
    assert.deepEqual(filterEvents('started')[0].params, {...info});
  });

  it('refuses audio with pictures, and a value that is not a boolean', async () => {
    const {driver, streamer} = setupStreamer();
    for (const [kind, audio] of [
      ['jpeg', true],
      ['video', 'yes'],
    ]) {
      await assert.rejects(
        driver.linuxStartMediaStream(
          kind as string,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          audio as boolean,
        ),
        errors.InvalidArgumentError,
      );
    }
    assert.equal(streamer.opened.length, 0);
  });

  it('sends audio in events of its own, which Appium never skips, batched apart from the video', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    const info = await startVideo(driver, 1000, undefined, true);
    streamer.makeVideoUnit(1, true);
    streamer.makeAudioUnit(11);
    streamer.makeVideoUnit(2);
    streamer.makeAudioUnit(12);
    driver.eventEmitter.emit('bidiBackpressure', {
      method: `${MODULE}.units`,
      state: 'dropping',
      dropped: 2,
      chain: `${info.streamId}:video`,
    });
    await driver.linuxStopMediaStream(info.streamId);
    assert.deepEqual(readBatches(filterEvents), [
      [1, 2],
      [11, 12],
    ]);
    const [video, audio] = filterEvents('units');
    assert.equal(video.params?.dropped, 2);
    assert.equal(audio.params?.dropped, 0);
    assert.deepEqual(audio.delivery, {policy: 'reliable'});
    assert.deepEqual(
      (audio.params as {units: {track: string; seq: number}[]}).units.map((u) => [u.track, u.seq]),
      [
        ['audio', 0],
        ['audio', 1],
      ],
    );
  });

  it('asks for a keyframe for a client that comes, also if audio is the first that it gets', async () => {
    const {driver, streamer, filterEvents} = setupStreamer(false);
    await startVideo(driver, 0, undefined, true);
    streamer.makeAudioUnit(11);
    driver.bidiEventSubs = {[MODULE]: ['']};
    streamer.makeAudioUnit(12);
    await sleep(250);
    assert.equal(streamer.keyFrameRequests, 1);
    assert.deepEqual(readBatches(filterEvents), [[12]], 'what came before the client is not kept');
  });

  it('moves a bitrate out of range into it', async () => {
    const {driver, streamer} = setupStreamer();
    await startVideo(driver, 0, 1);
    assert.equal((streamer.opened[0].video as {bitrate: number}).bitrate, 100_000);
  });

  it('does not take screenshots when the screen cannot be streamed', async () => {
    const {driver, helper, streamer} = setupStreamer();
    streamer.failWith = new StreamUnavailableError('OpenH264 is not installed');
    await assert.rejects(startVideo(driver), (e: Error) => {
      assert.ok(e instanceof errors.UnsupportedOperationError);
      assert.match(e.message, /OpenH264 is not installed/);
      return true;
    });
    assert.equal(helper.screenshots.length, 0);
  });

  it('sends the units from a keyframe on, each one, as a chain of droppable events', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    const info = await startVideo(driver);
    streamer.makeVideoUnit(1);
    streamer.makeVideoUnit(2, true);
    streamer.makeVideoUnit(3);
    streamer.makeVideoUnit(3);
    assert.deepEqual(readBatches(filterEvents), [[2], [3], [3]]);
    assert.deepEqual(
      filterEvents('units').map((e) => e.delivery),
      [true, false, false].map((syncPoint) => ({policy: 'droppable', chain: `${info.streamId}:video`, syncPoint})),
    );
    assert.deepEqual(
      filterEvents('units').map((e) => (e.params as {units: {seq: number}[]}).units[0].seq),
      [0, 1, 2],
    );
  });

  it('batches the units, and starts a new batch at a keyframe and at the end', async () => {
    const {driver, streamer, filterEvents} = setupStreamer();
    const info = await startVideo(driver, 1000);
    streamer.makeVideoUnit(1, true);
    streamer.makeVideoUnit(2);
    streamer.makeVideoUnit(3, true);
    streamer.makeVideoUnit(4);
    assert.deepEqual(readBatches(filterEvents), [[1, 2]]);
    await driver.linuxStopMediaStream(info.streamId);
    assert.deepEqual(readBatches(filterEvents), [
      [1, 2],
      [3, 4],
    ]);
  });

  it('pauses without a subscriber, and asks for a keyframe for one that comes', async () => {
    const {driver, streamer, filterEvents} = setupStreamer(false);
    await startVideo(driver);
    streamer.makeVideoUnit(1, true);
    assert.deepEqual(streamer.active, [false]);
    driver.bidiEventSubs = {[MODULE]: ['']};
    await sleep(250);
    assert.deepEqual(streamer.active, [false, true]);
    assert.equal(streamer.keyFrameRequests, 1);
    streamer.makeVideoUnit(2);
    streamer.makeVideoUnit(3, true);
    assert.deepEqual(readBatches(filterEvents), [[3]]);
  });

  it('asks for a keyframe when Appium skips the video, at most one per second', async () => {
    const {driver, streamer} = setupStreamer();
    const info = await startVideo(driver);
    const skip = (chain?: string) =>
      driver.eventEmitter.emit('bidiBackpressure', {
        method: `${MODULE}.units`,
        state: 'dropping',
        dropped: 1,
        chain,
      });
    skip();
    assert.equal(streamer.keyFrameRequests, 0, 'not of this stream');
    skip(`${info.streamId}:video`);
    skip(`${info.streamId}:video`);
    assert.equal(streamer.keyFrameRequests, 1);
    await sleep(1100);
    assert.equal(streamer.keyFrameRequests, 2);
  });

  it('asks for no keyframe when Appium has recovered, as the one that it waited for is on its way', async () => {
    const {driver, streamer} = setupStreamer();
    const {streamId} = await startVideo(driver);
    const chain = `${streamId}:video`;
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'recovered', dropped: 1, chain});
    await sleep(1100);
    assert.equal(streamer.keyFrameRequests, 0);
  });
});

describe('linux: getMediaStreamCapabilities', () => {
  it('lists video when the streamer has an encoder, and says why when it has none', async () => {
    const {driver} = setup();
    driver.streamer = {
      getStreamSupport: async () => ({
        h264: {encoder: 'OpenH264 2.6.0', maxWidth: 3840, maxHeight: 2160},
        unavailable: null,
        audioUnavailable: null,
      }),
    } as unknown as ScreenStreamer;
    const capabilities = await driver.linuxGetMediaStreamCapabilities();
    assert.deepEqual(capabilities.kinds, ['jpeg', 'video']);
    assert.equal(capabilities.audio, true);
    assert.equal(capabilities.codecs.h264[0].name, 'OpenH264 2.6.0');

    driver.streamer = new ScreenStreamer(() => null);
    assert.deepEqual(await driver.linuxGetMediaStreamCapabilities(), {
      supported: true,
      kinds: ['jpeg'],
      audio: false,
      codecs: {h264: [], hevc: []},
      videoUnavailable: 'The streamer is not installed',
      audioUnavailable: 'The streamer is not installed',
    });
  });
});

describe('PollingFeed and readJpegSize', () => {
  it('reads dimensions with 0xFF fill bytes, standalone markers, and exact-length SOF segments', () => {
    // SOI + standalone RST0 (no length) + 0xFF fill bytes + exact 7-byte SOF0 (length=7, prec=8, h=480, w=640)
    const exactSof = Buffer.from([
      0xff, 0xd8, 0xff, 0xd0, 0xff, 0xff, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x01, 0xe0, 0x02, 0x80,
    ]);
    assert.deepEqual(readJpegSize(exactSof), {width: 640, height: 480});

    // Rejects non-JPEG bytes even if offset 2 looks like an SOF0 marker
    const nonJpeg = Buffer.from([0x89, 0x50, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x01, 0xe0, 0x02, 0x80]);
    assert.equal(readJpegSize(nonJpeg), null);

    // Stops at SOS (0xDA) instead of parsing scan payload bytes
    const afterSos = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x01, 0xe0, 0x02, 0x80]);
    assert.equal(readJpegSize(afterSos), null);

    // Rejects malformed segment length < 2
    const badLength = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x01, 0xe0, 0x02, 0x80,
    ]);
    assert.equal(readJpegSize(badLength), null);
  });

  it('does not repeat onFormat on subsequent frames when the JPEG dimensions are unchanged', async () => {
    const frames = [createFakeJpeg(640, 480, 0), createFakeJpeg(640, 480, 1), createFakeJpeg(800, 600, 2)];
    let index = 0;
    const formats: {width: number; height: number}[] = [];
    let units = 0;
    const feed = new PollingFeed(
      async () => frames[Math.min(index++, frames.length - 1)],
      {
        kind: 'jpeg',
        fps: 60,
        quality: 80,
        scale: 100,
        batchMs: 0,
        idleHeartbeatMs: 0,
        audio: false,
      },
      createDriver(createHelper()).log,
    );
    try {
      await feed.start(
        {
          onFormat: ({width, height}) => formats.push({width, height}),
          onUnit: () => {
            units++;
          },
          onEnd: () => {},
        },
        {hasSubscribers: () => true, isCongested: () => false},
      );
      await waitFor(() => units >= 3, 'three polled frames');
      assert.deepEqual(formats, [
        {width: 640, height: 480},
        {width: 800, height: 600},
      ]);
    } finally {
      await feed.stop();
    }
  });
});
