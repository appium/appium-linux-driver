import assert from 'node:assert/strict';
import {after, afterEach, before, beforeEach, describe, it} from 'node:test';

import type {AppiumLogger} from '@appium/types';
import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {HelperClient, HelperRequestError, resolveHelperPath} from '../../lib/helper/client.js';
import {ERROR_INVALID_PARAMS, ERROR_METHOD_NOT_FOUND} from '../../lib/helper/protocol.js';
import {HOST, PORT, TEST_APP, TEST_TIMEOUT} from '../utils.js';

const CAPS = {
  platformName: 'linux',
  'appium:automationName': 'Linux',
  'appium:appPath': TEST_APP,
};
const LOG = {debug() {}, warn() {}} as unknown as AppiumLogger;
const LEFT = 0;
const KEY_LEFTSHIFT = 42;
const KEY_8 = 9;

interface InputInfo {
  backend: string;
  layout: string | null;
  unicode: string;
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
    assert.equal(info.layout, 'us');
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

  it('should keep a key held between two requests', async () => {
    await helper.request('input.type', {text: '7'});
    await helper.request('input.key', {code: KEY_LEFTSHIFT, down: true});
    await helper.request('input.key', {code: KEY_8, down: true});
    await helper.request('input.key', {code: KEY_8, down: false});
    await helper.request('input.key', {code: KEY_LEFTSHIFT, down: false});
    // Shift+8 is the multiplication sign; a plain 8 would make the expression 78
    await driver!.waitUntil(async () => /^7\D$/.test(await expression()), {
      timeout: 5000,
      interval: 50,
      timeoutMsg: 'Shift was not held while 8 was typed',
    });
  });

  it('should reject a pointer position outside the screen', async () => {
    const {region} = await helper.request<InputInfo>('input.info');
    await assert.rejects(
      async () => await helper.request('input.pointerMove', {x: region.x + region.width, y: 0}),
      (e: unknown) => e instanceof HelperRequestError && e.code === ERROR_INVALID_PARAMS,
    );
  });

  it('should report an unknown input method as not found', async () => {
    await assert.rejects(
      async () => await helper.request('input.scroll'),
      (e: unknown) => e instanceof HelperRequestError && e.code === ERROR_METHOD_NOT_FOUND,
    );
  });

  it('should type characters that the layout does not have', async () => {
    const {unicode} = await helper.request<InputInfo>('input.info');
    assert.equal(unicode, 'any');
    // Mixed with the keys of the US layout, in the order that they are given
    await helper.request('input.type', {text: '7é日😀ß€+Ж'});
    await expectExpression('7é日😀ß€+Ж');
    // The keymap is back to the compositor's own: the next text needs no change of it
    await helper.request('input.type', {text: '3'});
    await expectExpression('7é日😀ß€+Ж3');
  });

  it('should type more new characters than one keymap holds', async () => {
    const text = Array.from({length: 300}, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
    await helper.request('input.type', {text});
    await expectExpression(text);
  });

  it('should reject a character that has no keysym before typing anything', async () => {
    await assert.rejects(
      async () => await helper.request('input.type', {text: 'a\u0001'}),
      (e: unknown) => e instanceof HelperRequestError && e.code === ERROR_INVALID_PARAMS,
    );
    assert.equal(await expression(), '');
  });

  it('should press a character beyond the layout as a key', async () => {
    await helper.request('input.key', {char: 'é', down: true});
    await helper.request('input.key', {char: 'é', down: false});
    await expectExpression('é');
  });
});
