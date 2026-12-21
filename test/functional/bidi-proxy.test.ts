import assert from 'node:assert/strict';
import path from 'node:path';
import {afterEach, describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {ConditionUnmetError, waitForCondition} from 'asyncbox';
import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {BidiClient} from '../helpers/bidi-client.js';
import {HOST, PORT, TEST_TIMEOUT} from '../utils.js';

// Like `webview-contexts.test.ts`, this needs Electron and its Chromedriver
const ELECTRON = process.env.APPIUM_TEST_ELECTRON;
const CHROMEDRIVER = process.env.APPIUM_TEST_CHROMEDRIVER;
const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../test/fixtures/electron-app');
const skip = !ELECTRON || !CHROMEDRIVER ? 'APPIUM_TEST_ELECTRON and APPIUM_TEST_CHROMEDRIVER are not set' : false;

describe('LinuxDriver - BiDi of web views', {timeout: TEST_TIMEOUT, skip}, () => {
  let driver: Browser | null = null;
  let bidi: BidiClient | null = null;

  afterEach(async () => {
    bidi?.close();
    bidi = null;
    try {
      await driver?.deleteSession();
    } finally {
      driver = null;
    }
  });

  async function startSession(forwardBiDi: boolean): Promise<Browser> {
    const session = await remote({
      hostname: HOST,
      port: PORT,
      capabilities: {
        platformName: 'linux',
        webSocketUrl: true,
        'appium:automationName': 'Linux',
        'appium:appPath': ELECTRON,
        'appium:arguments': [APP_DIR, '--no-sandbox', '--force-renderer-accessibility'],
        'appium:webviewEnabled': true,
        'appium:chromedriverExecutable': CHROMEDRIVER,
        'appium:chromedriverForwardBiDi': forwardBiDi,
        'appium:launchTimeout': 60_000,
      } as WebdriverIO.Capabilities,
      logLevel: 'error',
    });
    driver = session;
    return session;
  }

  async function switchToWebView(session: Browser): Promise<void> {
    let contexts: string[] = [];
    const hasWebView = async () => (contexts = (await session.getContexts()) as string[]).length >= 2;
    await waitForCondition(hasWebView, {waitMs: 20_000, intervalMs: 500}).catch((e) => {
      if (!ConditionUnmetError.is(e)) {
        throw e;
      }
    });
    assert.equal(contexts.length, 2, `no web view in ${JSON.stringify(contexts)}`);
    await session.switchContext(contexts[1]);
  }

  it('forwards the BiDi commands and events of the web view, and keeps the events of the driver', async () => {
    const session = await startSession(true);
    await switchToWebView(session);
    // The connection is forwarded to the Chromedriver that runs when it is made
    bidi = await BidiClient.connect(String(session.capabilities.webSocketUrl));

    const {contexts} = await bidi.send('browsingContext.getTree');
    assert.equal(contexts.length, 1);
    await bidi.send('session.subscribe', {
      events: ['log.entryAdded', 'browsingContext.load', 'browsingContext.domContentLoaded', 'appium:mediaStream'],
    });
    // `execute` would go over BiDi with `webSocketUrl`, which the driver does not offer; the classic command does not
    await session.executeScript('console.log("hello-from-the-web-view"); console.error("bad-from-the-web-view")', []);
    const log = await bidi.waitForEvent('log.entryAdded', (p) => p.text === 'hello-from-the-web-view');
    assert.equal(log.level, 'info');
    assert.equal((await bidi.waitForEvent('log.entryAdded', (p) => p.text === 'bad-from-the-web-view')).level, 'error');

    await bidi.send('browsingContext.reload', {context: contexts[0].context, wait: 'complete'});
    await bidi.waitForEvent('browsingContext.load');
    await bidi.waitForEvent('browsingContext.domContentLoaded');

    // The events of the driver itself still reach the client through the forwarded connection
    await session.executeScript('linux: startMediaStream', [{fps: 10}]);
    await bidi.waitForEvent('appium:mediaStream.started');
    const units = await bidi.waitForEvent('appium:mediaStream.units');
    assert.deepEqual([...Buffer.from(units.units[0].data, 'base64').subarray(0, 2)], [0xff, 0xd8]);
  });

  it('leaves a connection that was made before the web view with the driver', async () => {
    const session = await startSession(true);
    bidi = await BidiClient.connect(String(session.capabilities.webSocketUrl));
    await switchToWebView(session);
    await assert.rejects(bidi.send('browsingContext.getTree'));
  });

  it('does not forward without the capability', async () => {
    const session = await startSession(false);
    await switchToWebView(session);
    bidi = await BidiClient.connect(String(session.capabilities.webSocketUrl));
    await assert.rejects(bidi.send('browsingContext.getTree'));
  });
});
