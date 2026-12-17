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
const SHIFT = '\uE008';

const press = (...keys: string[]) =>
  keys.flatMap((value) => [
    {type: 'keyDown', value},
    {type: 'keyUp', value},
  ]);

describe('W3C actions', {timeout: TEST_TIMEOUT}, () => {
  let driver: Browser;

  beforeEach(async () => {
    driver = await remote({hostname: HOST, port: PORT, capabilities: CAPS, logLevel: 'error'});
  });

  afterEach(async () => {
    await driver.deleteSession();
  });

  const expectExpression = async (matches: (text: string) => boolean, message: string) =>
    await driver
      .waitUntil(async () => matches(await (await driver.$('~source_view')).getText()), {
        timeout: 5000,
        interval: 50,
        timeoutMsg: message,
      })
      .catch(async (e: Error) => {
        throw new Error(`${e.message}; the display shows '${await (await driver.$('~source_view')).getText()}'`);
      });

  it('should type with key actions', async () => {
    await driver.performActions([{type: 'key', id: 'keyboard', actions: press('7', '+', '3')}]);
    await expectExpression((text) => text === '7+3', 'the expression did not become 7+3');
  });

  it('should hold Shift across actions until they are released', async () => {
    await driver.performActions([
      {type: 'key', id: 'keyboard', actions: [...press('7'), {type: 'keyDown', value: SHIFT}, ...press('8')]},
    ]);
    // Shift+8 is the multiplication sign; a plain 8 would make the expression 78
    await expectExpression((text) => /^7\D$/.test(text), 'Shift was not held while 8 was typed');
    await driver.releaseActions();
    await driver.performActions([{type: 'key', id: 'keyboard', actions: press('8')}]);
    await expectExpression((text) => /^7\D8$/.test(text), 'Shift was still held after releaseActions');
  });

  it('should refuse a pointer move, because Mutter does not tell where the window is', async () => {
    await assert.rejects(
      async () =>
        await driver.performActions([
          {type: 'pointer', id: 'mouse', actions: [{type: 'pointerMove', x: 5, y: 5}]},
        ] as any),
      /unsupported operation.*Mutter has no window API/,
    );
  });

  it('should refuse the wheel', async () => {
    await assert.rejects(
      async () => await driver.performActions([{type: 'wheel', id: 'wheel', actions: []}] as any),
      /not supported yet/,
    );
  });
});
