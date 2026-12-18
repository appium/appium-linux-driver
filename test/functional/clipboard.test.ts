import assert from 'node:assert/strict';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {HOST, PORT, TEST_APP, TEST_TIMEOUT} from '../utils.js';

const CAPS = {
  platformName: 'linux',
  'appium:automationName': 'Linux',
  'appium:appPath': TEST_APP,
};
const encodeBase64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const decodeBase64 = (text: string) => Buffer.from(text, 'base64').toString('utf8');

// The headless session runs GNOME Shell with the extension of the driver, which reads and sets the clipboard
describe('clipboard on GNOME Shell', {timeout: TEST_TIMEOUT}, () => {
  let driver: Browser;
  const set = async (text: string, contentType?: string) =>
    await driver.executeScript('linux: setClipboard', [
      {content: encodeBase64(text), ...(contentType && {contentType})},
    ]);
  const get = async () => decodeBase64((await driver.executeScript('linux: getClipboard', [{}])) as string);

  beforeEach(async () => {
    driver = await remote({hostname: HOST, port: PORT, capabilities: CAPS, logLevel: 'error'});
  });

  afterEach(async () => {
    await driver.deleteSession();
  });

  it('reads back the text that it sets', async () => {
    await set('Appium 🐧 clipboard\nsecond line');
    assert.equal(await get(), 'Appium 🐧 clipboard\nsecond line');
  });

  it('replaces the text and clears it with an empty one', async () => {
    await set('first');
    await set('second');
    assert.equal(await get(), 'second');
    await set('');
    assert.equal(await get(), '');
  });

  it('takes a text of 500 KiB', async () => {
    const text = 'x'.repeat(500 * 1024);
    await set(text);
    assert.equal(await get(), text);
  });

  it('refuses a content type that it does not support', async () => {
    await assert.rejects(async () => await set('x', 'image'), /not supported/);
    await assert.rejects(async () => await set('x', 'video'), /not known/);
  });
});
