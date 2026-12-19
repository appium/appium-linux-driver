import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {OptionalSessionChannelsCheck} from '../../lib/doctor/channel-checks.js';
import {HelperRequestError} from '../../lib/helper/client.js';
import {ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';
import {createProbe} from '../helpers/doctor-probe.js';

describe('OptionalSessionChannelsCheck', () => {
  interface Answers {
    [method: string]: unknown;
  }
  const createHelper = (answers: Answers, hang: string[] = []) => {
    const state = {running: true, stops: 0};
    return {
      state,
      start: () => ({
        get running() {
          return state.running;
        },
        request: async <T>(method: string): Promise<T> => {
          if (hang.includes(method)) {
            return await new Promise<T>(() => {});
          }
          const answer = answers[method];
          if (answer instanceof Error) {
            throw answer;
          }
          return answer as T;
        },
        stop: async () => {
          state.running = false;
          state.stops++;
        },
      }),
    };
  };
  const working = {
    'input.info': {backend: 'libei'},
    'window.list': {backend: 'mutter', windows: []},
    'capture.screenshot': {backend: 'mutter', png: ''},
    'clipboard.getText': {backend: 'mutter', text: ''},
  };

  it('lists the backends of the channels that work, and stops the helper', async () => {
    const {start, state} = createHelper(working);
    const result = await new OptionalSessionChannelsCheck(createProbe({}), start).diagnose();
    assert.deepEqual(
      [result.ok, result.message],
      [true, 'Working: input (libei), windows (mutter), screenshots (mutter), clipboard (mutter)'],
    );
    assert.ok(state.stops >= 1);
  });

  it('reports the reason of each channel that does not', async () => {
    const unavailable = new HelperRequestError('the extension is not enabled', ERROR_UNAVAILABLE);
    const {start} = createHelper({...working, 'window.list': unavailable, 'capture.screenshot': unavailable});
    const result = await new OptionalSessionChannelsCheck(createProbe({}), start).diagnose();
    assert.equal(result.ok, false);
    assert.match(result.message, /Working: input \(libei\), clipboard \(mutter\)/);
    assert.match(result.message, /windows: the extension is not enabled; screenshots: the extension is not enabled/);
  });

  it('stops at a request that does not answer and does not blame the others for it', async () => {
    const {start} = createHelper(working, ['window.list']);
    const result = await new OptionalSessionChannelsCheck(createProbe({}), start, 50).diagnose();
    assert.equal(result.ok, false);
    assert.match(result.message, /Working: input \(libei\)\./);
    assert.match(result.message, /windows: no answer in 0\.05 s/);
    assert.match(result.message, /Not checked, since the helper stopped: screenshots, clipboard/);
    assert.doesNotMatch(result.message.split('. Not checked')[0], /screenshots/);
  });

  it('says that a helper that did not start is the problem', async () => {
    const dead = {running: false, request: async <T>() => ({}) as T, stop: async () => {}};
    const result = await new OptionalSessionChannelsCheck(createProbe({}), () => dead).diagnose();
    assert.equal(result.ok, false);
    assert.match(result.message, /did not start/);
  });

  it('is skipped without a helper', async () => {
    const result = await new OptionalSessionChannelsCheck(createProbe({}), () => null).diagnose();
    assert.deepEqual([result.ok, result.message], [true, 'Skipped: there is no native helper to ask']);
  });
});
