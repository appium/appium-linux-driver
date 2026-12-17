import assert from 'node:assert/strict';
import {after, afterEach, before, beforeEach, describe, it} from 'node:test';

import type {AppiumLogger} from '@appium/types';
import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {HelperClient, resolveHelperPath} from '../../lib/helper/client.js';
import {HOST, PORT, TEST_APP, TEST_TIMEOUT} from '../utils.js';

const CAPS = {
  platformName: 'linux',
  'appium:automationName': 'Linux',
  'appium:appPath': TEST_APP,
};
const LOG = {debug() {}, warn() {}} as unknown as AppiumLogger;
const LEFT = 0;

interface InputInfo {
  backend: string;
  region: {x: number; y: number; width: number; height: number};
}

describe('native helper - input', {timeout: TEST_TIMEOUT}, () => {
  let helper: HelperClient;
  let driver: Browser | null = null;

  before(() => {
    const path = resolveHelperPath();
    assert.ok(path, 'build the helper first: npm run build:helper');
    helper = HelperClient.start(path, LOG);
  });

  after(async () => await helper.stop());

  beforeEach(async () => {
    driver = await remote({hostname: HOST, port: PORT, capabilities: CAPS, logLevel: 'error'});
  });

  afterEach(async () => {
    await driver?.deleteSession();
    driver = null;
  });

  const expression = async () => await (await driver!.$('~source_view')).getText();
  const expectExpression = async (expected: string) =>
    await driver!.waitUntil(async () => (await expression()) === expected, {
      timeout: 5000,
      interval: 50,
      timeoutMsg: `the expression did not become ${expected}`,
    });

  it('should report the compositor backend', async () => {
    const info = await helper.request<InputInfo>('input.info');
    assert.equal(info.backend, 'libei');
    assert.ok(info.region.width > 0 && info.region.height > 0);
  });

  it('should type text into the focused window', async () => {
    await helper.request('input.type', {text: '7+3'});
    await expectExpression('7+3');
  });

  it('should click at a screen position', async () => {
    const {region} = await helper.request<InputInfo>('input.info');
    // The first window of a headless session is centered, which is a placement default, not a contract
    const window = await driver!.getWindowSize();
    const nine = await driver!.$('~calc_9_button');
    const button = await driver!.getElementRect(nine.elementId);
    const x = region.x + (region.width - window.width) / 2 + button.x + button.width / 2;
    const y = region.y + (region.height - window.height) / 2 + button.y + button.height / 2;
    await helper.request('input.pointerMove', {x, y});
    await helper.request('input.button', {button: LEFT, down: true});
    await helper.request('input.button', {button: LEFT, down: false});
    await expectExpression('9');
  });

  it('should reject characters that the layout does not have', async () => {
    await assert.rejects(async () => await helper.request('input.type', {text: 'é'}), /US keyboard layout/);
  });
});
