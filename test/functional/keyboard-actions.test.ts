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

  it('should click the element that a pointer move goes to', async () => {
    const nine = await driver.$('~calc_9_button');
    await driver.performActions([
      {
        type: 'pointer',
        id: 'mouse',
        actions: [
          {type: 'pointerMove', x: 0, y: 0, origin: {'element-6066-11e4-a52e-4f735466cecf': nine.elementId}},
          {type: 'pointerDown', button: 0},
          {type: 'pointerUp', button: 0},
        ],
      },
    ] as any);
    await expectExpression((text) => text === '9', 'the click did not reach the 9 button');
  });

  it('should click at a position of the window, which is where the content area starts', async () => {
    const nine = await driver.$('~calc_9_button');
    const {x, y, width, height} = await driver.getElementRect(nine.elementId);
    await driver.performActions([
      {
        type: 'pointer',
        id: 'mouse',
        actions: [
          {type: 'pointerMove', x: Math.floor(x + width / 2), y: Math.floor(y + height / 2)},
          {type: 'pointerDown', button: 0},
          {type: 'pointerUp', button: 0},
        ],
      },
    ] as any);
    await expectExpression((text) => text === '9', 'the click did not reach the 9 button');
  });

  it('should refuse the wheel', async () => {
    await assert.rejects(
      async () => await driver.performActions([{type: 'wheel', id: 'wheel', actions: []}] as any),
      /not supported yet/,
    );
  });
});
