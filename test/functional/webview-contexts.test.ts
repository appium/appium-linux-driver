import assert from 'node:assert/strict';
import path from 'node:path';
import {afterEach, describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {ConditionUnmetError, waitForCondition} from 'asyncbox';
import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {HOST, PORT, TEST_TIMEOUT} from '../utils.js';

// Electron and its Chromedriver are not in the test image: the test runs where APPIUM_TEST_ELECTRON and
// APPIUM_TEST_CHROMEDRIVER (the paths of the executables) are set, and the server allows
// `linux:chromedriver_allow_any_executable` (the Chromedriver of Electron is not a build that Google ships)
const ELECTRON = process.env.APPIUM_TEST_ELECTRON;
const CHROMEDRIVER = process.env.APPIUM_TEST_CHROMEDRIVER;
const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../test/fixtures/electron-app');
const skip = !ELECTRON || !CHROMEDRIVER ? 'APPIUM_TEST_ELECTRON and APPIUM_TEST_CHROMEDRIVER are not set' : false;

describe('LinuxDriver - web view contexts', {timeout: TEST_TIMEOUT, skip}, () => {
  let driver: Browser | null = null;

  afterEach(async () => {
    try {
      await driver?.deleteSession();
    } finally {
      driver = null;
    }
  });

  it('switches between the native context and the web view of an Electron app', async () => {
    driver = await remote({
      hostname: HOST,
      port: PORT,
      capabilities: {
        platformName: 'linux',
        'appium:automationName': 'Linux',
        'appium:appPath': ELECTRON,
        'appium:arguments': [APP_DIR, '--no-sandbox', '--force-renderer-accessibility'],
        'appium:webviewEnabled': true,
        'appium:chromedriverExecutable': CHROMEDRIVER,
        'appium:launchTimeout': 60_000,
      } as WebdriverIO.Capabilities,
      logLevel: 'error',
    });
    assert.equal(await driver.getContext(), 'NATIVE_APP');

    let contexts: string[] = [];
    const browser = driver;
    const hasWebView = async () => (contexts = (await browser.getContexts()) as string[]).length >= 2;
    await waitForCondition(hasWebView, {waitMs: 20_000, intervalMs: 500}).catch((e) => {
      if (!ConditionUnmetError.is(e)) {
        throw e;
      }
    });
    assert.equal(contexts[0], 'NATIVE_APP');
    assert.equal(contexts.length, 2, `no web view in ${JSON.stringify(contexts)}`);
    const details = (await driver.execute('linux: getContexts', {})) as {id: string; title?: string}[];
    assert.equal(details[1].id, contexts[1]);
    assert.equal(details[1].title, 'Hybrid page');

    await driver.switchContext(contexts[1]);
    assert.equal(await driver.getContext(), contexts[1]);
    assert.equal(await driver.getTitle(), 'Hybrid page');
    await driver.$('#press').click();
    assert.equal(await driver.$('#result').getText(), 'pressed');
    assert.equal(await driver.execute('return document.title'), 'Hybrid page');
    assert.match(await driver.getPageSource(), /<button id="press"/);

    await driver.switchContext('NATIVE_APP');
    assert.equal(await driver.getContext(), 'NATIVE_APP');
    assert.match(await driver.getPageSource(), /Press me/);
  });
});
