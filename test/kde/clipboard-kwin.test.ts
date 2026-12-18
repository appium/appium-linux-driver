import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import {HelperClient, HelperRequestError, resolveHelperPath} from '../../lib/helper/client.js';
import {ERROR_INVALID_PARAMS} from '../../lib/helper/protocol.js';

// KWin hands the clipboard to the helper through the data-control protocol, with no permission step
describe('clipboard on KWin', {timeout: 60_000}, () => {
  let helper: HelperClient;

  const set = async (text: string) => await helper.request<{backend: string}>('clipboard.setText', {text});
  const get = async () => await helper.request<{backend: string; text: string}>('clipboard.getText', {});

  before(() => {
    const path = resolveHelperPath();
    assert.ok(path, 'build the helper first (npm run build:helper), or point APPIUM_LINUX_HELPER to a build');
    helper = HelperClient.start(path, {debug() {}, warn() {}} as any);
  });

  after(async () => await helper?.stop());

  it('reads back the text that it sets', async () => {
    assert.equal((await set('héllo 🐧\nsecond line')).backend, 'data-control');
    assert.deepEqual(await get(), {backend: 'data-control', text: 'héllo 🐧\nsecond line'});
  });

  it('replaces the text and clears it with an empty one', async () => {
    await set('first');
    await set('second');
    assert.equal((await get()).text, 'second');
    await set('');
    assert.equal((await get()).text, '');
  });

  it('serves a text of 1 MiB to a reader', async () => {
    const text = 'y'.repeat(1 << 20);
    await set(text);
    assert.equal((await get()).text.length, text.length);
  });

  it('refuses a text that is too long or has a NUL character', async () => {
    for (const text of ['z'.repeat((1 << 20) + 1), 'a\0b']) {
      await assert.rejects(
        async () => await set(text),
        (e: unknown) => e instanceof HelperRequestError && e.code === ERROR_INVALID_PARAMS,
      );
    }
  });
});
