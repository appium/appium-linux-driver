import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {OptionalScreenStreamCheck} from '../../lib/doctor/index.js';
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
