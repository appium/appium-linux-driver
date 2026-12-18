import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {errors} from 'appium/driver.js';

import {HelperRequestError} from '../../lib/helper/client.js';
import {
  CLIPBOARD_PROTOCOL,
  ERROR_INTERNAL,
  ERROR_INVALID_PARAMS,
  ERROR_UNAVAILABLE,
} from '../../lib/helper/protocol.js';
import {FakeHelper} from '../helpers/fake-helper.js';
import {createDriver, createHelper} from '../helpers/mouse-session.js';

const encodeBase64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('clipboard', () => {
  it('sets the text from base64 and reads it back as base64', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.linuxSetClipboard(encodeBase64('héllo\nwörld ✓'));
    assert.equal(helper.clipboard, 'héllo\nwörld ✓');
    assert.equal(await driver.linuxGetClipboard(), encodeBase64('héllo\nwörld ✓'));
  });

  it('reads an empty clipboard as an empty string and sets an empty text', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    assert.equal(await driver.linuxGetClipboard('plaintext'), '');
    await driver.linuxSetClipboard('');
    assert.equal(helper.clipboard, '');
  });

  it('refuses content that is not base64 of UTF-8 text without asking the helper', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    for (const content of ['not base64!', 'abc', Buffer.from([0xff, 0xfe]).toString('base64')]) {
      await assert.rejects(async () => await driver.linuxSetClipboard(content), errors.InvalidArgumentError);
    }
    assert.deepEqual(helper.requests, []);
  });

  it('keeps a leading byte order mark', async () => {
    const helper = createHelper();
    await createDriver(helper).linuxSetClipboard(encodeBase64('\uFEFFabc'));
    assert.equal(helper.clipboard, '\uFEFFabc');
  });

  it('refuses a text that is too long or has a NUL character without asking the helper', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    for (const text of ['x'.repeat((1 << 20) + 1), 'a\0b']) {
      await assert.rejects(async () => await driver.linuxSetClipboard(encodeBase64(text)), errors.InvalidArgumentError);
    }
    await driver.linuxSetClipboard(encodeBase64('x'.repeat(1 << 20)));
    assert.equal(helper.requests.length, 1);
  });

  it('tells a content type that is not known from one that is not supported yet', async () => {
    const driver = createDriver(createHelper());
    await assert.rejects(async () => await driver.linuxGetClipboard('video'), errors.InvalidArgumentError);
    await assert.rejects(async () => await driver.linuxGetClipboard('image'), errors.UnsupportedOperationError);
    await assert.rejects(
      async () => await driver.linuxSetClipboard(encodeBase64('x'), 'url'),
      errors.UnsupportedOperationError,
    );
  });

  it('reports a session without a clipboard channel as unsupported', async () => {
    const helper = new FakeHelper(new HelperRequestError('no clipboard', ERROR_UNAVAILABLE));
    await assert.rejects(async () => await createDriver(helper).linuxGetClipboard(), errors.UnsupportedOperationError);
  });

  it('reports a text that the helper refuses as an invalid argument', async () => {
    const helper = new FakeHelper(new HelperRequestError('too long', ERROR_INVALID_PARAMS));
    await assert.rejects(
      async () => await createDriver(helper).linuxSetClipboard(encodeBase64('x')),
      errors.InvalidArgumentError,
    );
  });

  it('reports a failure of the compositor as an unknown error', async () => {
    const helper = new FakeHelper(new HelperRequestError('the owner is stuck', ERROR_INTERNAL));
    await assert.rejects(async () => await createDriver(helper).linuxGetClipboard(), errors.UnknownError);
  });

  it('asks for an update of an old helper', async () => {
    const helper = createHelper();
    helper.protocol = CLIPBOARD_PROTOCOL - 1;
    await assert.rejects(async () => await createDriver(helper).linuxGetClipboard(), /update the helper/);
  });
});
