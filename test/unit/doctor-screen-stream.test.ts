import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  OptionalScreenStreamCheck,
  OptionalScreenVideoCheck,
  OptionalScreenVideoSoundCheck,
} from '../../lib/doctor/index.js';
import type {CheckedStreamer} from '../../lib/doctor/stream-checks.js';

const makeCheck = (process: CheckedStreamer | null) => {
  const instance = new OptionalScreenStreamCheck(() => (process ? {path: '/opt/streamer', process} : null));
  instance.log = {debug() {}, info() {}, warn() {}, error() {}} as any;
  return instance;
};

const makeStreamer = (answers: Record<string, unknown>, stopped = {count: 0}): CheckedStreamer => ({
  request: async <T>(method: string) => {
    const answer = answers[method];
    if (answer instanceof Error) {
      throw answer;
    }
    return answer as T;
  },
  stop: async () => {
    stopped.count++;
  },
});

describe('OptionalScreenStreamCheck', () => {
  it('is fine, and says what is missing, if no streamer is installed', async () => {
    const result = await makeCheck(null).diagnose();
    assert.equal(result.ok, true);
    assert.match(result.message, /streamed as screenshots/);
  });

  it('tells the compositor that it streams from', async () => {
    const stopped = {count: 0};
    const result = await makeCheck(
      makeStreamer(
        {version: {version: '1.0.0', protocol: 1}, capabilities: {source: 'kwin', unavailable: null}},
        stopped,
      ),
    ).diagnose();
    assert.equal(result.ok, true);
    assert.match(result.message, /can stream the screen of kwin/);
    assert.equal(stopped.count, 1);
  });

  it('tells why this session cannot be streamed', async () => {
    const result = await makeCheck(
      makeStreamer({
        version: {version: '1.0.0', protocol: 1},
        capabilities: {source: null, unavailable: 'KWin does not offer zkde_screencast_unstable_v1 to this program'},
      }),
    ).diagnose();
    assert.equal(result.ok, false);
    assert.match(result.message, /zkde_screencast_unstable_v1/);
    assert.match(await new OptionalScreenStreamCheck(() => null).fix(), /configure-kde-session/);
  });

  it('says that libpipewire is needed when the streamer does not run', async () => {
    const result = await makeCheck(
      makeStreamer({version: new Error('The streamer exited unexpectedly (code 127)')}),
    ).diagnose();
    assert.equal(result.ok, false);
    assert.match(result.message, /libpipewire/);
  });

  it('refuses a streamer that is too old', async () => {
    const result = await makeCheck(makeStreamer({version: {version: '0.1.0', protocol: 0}})).diagnose();
    assert.equal(result.ok, false);
    assert.match(result.message, /speaks protocol 0/);
  });

  it('is optional and has no fix', () => {
    const instance = makeCheck(null);
    assert.equal(instance.isOptional(), true);
    assert.equal(instance.hasAutofix(), false);
  });
});

describe('OptionalScreenVideoCheck', () => {
  const diagnose = async (answer: unknown, stopped = {count: 0}) => {
    const check = new OptionalScreenVideoCheck(() => ({
      path: '/opt/streamer',
      process: makeStreamer({capabilities: answer}, stopped),
    }));
    return await check.diagnose();
  };

  it('tells the encoder that makes the video', async () => {
    const stopped = {count: 0};
    const result = await diagnose({video: {h264: {encoder: 'OpenH264 2.6.0'}}}, stopped);
    assert.equal(result.ok, true);
    assert.match(result.message, /H\.264 video with OpenH264 2\.6\.0/);
    assert.equal(stopped.count, 1);
  });

  it('fails, and says what to install, without OpenH264', async () => {
    const result = await diagnose({video: {h264: null, h264Unavailable: 'OpenH264 is not installed'}});
    assert.equal(result.ok, false);
    assert.match(result.message, /OpenH264 is not installed/);
    const check = new OptionalScreenVideoCheck(() => null);
    assert.equal(check.hasAutofix(), false);
    assert.equal(check.isOptional(), true);
    assert.match(await check.fix(), /libopenh264-8/);
  });

  it('asks to update a streamer that knows no video', async () => {
    const result = await diagnose({source: 'kwin'});
    assert.equal(result.ok, false);
    assert.match(result.message, /update or rebuild/);
  });

  it('leaves a streamer that is missing or does not run to the screen stream check', async () => {
    for (const result of [
      await new OptionalScreenVideoCheck(() => null).diagnose(),
      await diagnose(new Error('exited with code 127')),
    ]) {
      assert.equal(result.ok, true);
      assert.match(result.message, /^Skipped/);
    }
  });
});

describe('OptionalScreenVideoSoundCheck', () => {
  const diagnose = async (answer: unknown) => {
    const check = new OptionalScreenVideoSoundCheck(() => ({
      path: '/opt/streamer',
      process: makeStreamer({capabilities: answer}),
    }));
    return await check.diagnose();
  };

  it('is fine when the streamer can encode the audio', async () => {
    const result = await diagnose({video: {h264: {encoder: 'OpenH264'}}, audio: {codecs: ['aac']}});
    assert.equal(result.ok, true);
    assert.match(result.message, /AAC audio/);
  });

  it('does not say that audio can be added without H.264 video', async () => {
    const result = await diagnose({video: {h264: null}, audio: {codecs: ['aac']}});
    assert.equal(result.ok, true);
    assert.match(result.message, /^Skipped.*H\.264/);
  });

  it('fails, and says what to install, without FDK AAC', async () => {
    const result = await diagnose({audio: null, audioUnavailable: 'FDK AAC is not installed'});
    assert.equal(result.ok, false);
    assert.match(result.message, /FDK AAC is not installed/);
    const check = new OptionalScreenVideoSoundCheck(() => null);
    assert.equal(check.isOptional(), true);
    assert.match(await check.fix(), /libfdk-aac2/);
  });

  it('asks to update a streamer that knows no audio', async () => {
    const result = await diagnose({audio: false});
    assert.equal(result.ok, false);
    assert.match(result.message, /update or rebuild/);
  });

  it('leaves a streamer that is missing or does not run to the screen stream check', async () => {
    for (const result of [
      await new OptionalScreenVideoSoundCheck(() => null).diagnose(),
      await diagnose(new Error('exited with code 127')),
    ]) {
      assert.equal(result.ok, true);
      assert.match(result.message, /^Skipped/);
    }
  });
});
