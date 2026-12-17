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

// The headless GNOME session is a bare Mutter, which has no way to read or move the window of another client
describe('window geometry without a window channel', {timeout: TEST_TIMEOUT}, () => {
  let driver: Browser;

  beforeEach(async () => {
    driver = await remote({hostname: HOST, port: PORT, capabilities: CAPS, logLevel: 'error'});
  });

  afterEach(async () => {
    await driver.deleteSession();
  });

  it('reports the size that the toolkit gives', async () => {
    const rect = await driver.getWindowRect();
    assert.ok(rect.width > 0 && rect.height > 0, `the window is ${rect.width}x${rect.height}`);
  });

  it('refuses to move or resize and says why', async () => {
    const before = await driver.getWindowRect();
    for (const change of [
      async () => await driver.setWindowRect(10, 10, 500, 500),
      async () => await driver.maximizeWindow(),
      async () => await driver.minimizeWindow(),
      async () => await driver.fullscreenWindow(),
    ]) {
      await assert.rejects(change, /unsupported operation|no way to read or move windows/i);
    }
    assert.deepEqual(await driver.getWindowRect(), before);
  });
});
