import assert from 'node:assert/strict';
import {afterEach, beforeEach, describe, it} from 'node:test';
import {inflateSync} from 'node:zlib';

import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {HOST, PORT, TEST_APP, TEST_TIMEOUT} from '../utils.js';

const CAPS = {
  platformName: 'linux',
  'appium:automationName': 'Linux',
  'appium:appPath': TEST_APP,
};

/** Reads the size from the header of a PNG, and how many different byte values its pixels hold */
function readPng(base64: string): {width: number; height: number; values: number} {
  const png = Buffer.from(base64, 'base64');
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'not a PNG');
  const data: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') {
      data.push(png.subarray(at + 8, at + 8 + length));
    }
    at += 12 + length;
  }
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
    values: new Set(inflateSync(Buffer.concat(data))).size,
  };
}

// The headless session runs GNOME Shell with the extension of the driver, which takes the pictures inside the shell
describe('screenshots on GNOME Shell', {timeout: TEST_TIMEOUT}, () => {
  let driver: Browser;

  // A full screen window fills the screen, whatever its size
  const readScreenSize = async () => {
    const {width, height} = await driver.fullscreenWindow();
    return {width, height};
  };

  beforeEach(async () => {
    driver = await remote({hostname: HOST, port: PORT, capabilities: CAPS, logLevel: 'error'});
  });

  afterEach(async () => {
    await driver.deleteSession();
  });

  it('takes the whole screen, with the application on it', async () => {
    const screen = await readScreenSize();
    const png = readPng(await driver.takeScreenshot());
    assert.deepEqual([png.width, png.height], [screen.width, screen.height]);
    assert.ok(png.values > 16, `the picture has ${png.values} different values: is it blank?`);
  });

  it('takes a screenshot of each display, or of one', async () => {
    const displays = (await driver.executeScript('linux: listDisplays', [])) as Array<{id: string}>;
    const shots = (await driver.executeScript('linux: screenshots', [])) as Array<{id: string; payload: string}>;
    assert.deepEqual(
      shots.map((s) => s.id),
      displays.map((d) => d.id),
    );
    // The headless session has one monitor, of the size of the screen, at scale 1
    const screen = await readScreenSize();
    const png = readPng(shots[0].payload);
    assert.deepEqual([png.width, png.height], [screen.width, screen.height]);
    assert.ok(png.values > 16, `the picture has ${png.values} different values: is it blank?`);
    const [one] = (await driver.executeScript('linux: screenshots', [{displayId: displays[0].id}])) as Array<{
      id: string;
    }>;
    assert.equal(one.id, displays[0].id);
  });

  it('takes the area that an element covers', async () => {
    const button = await driver.$('~calc_7_button');
    const rect = await button.getElementRect(button.elementId);
    const png = readPng(await driver.takeElementScreenshot(button.elementId));
    // The area takes in every pixel that the element touches
    assert.ok(Math.abs(png.width - rect.width) <= 1 && Math.abs(png.height - rect.height) <= 1, JSON.stringify(rect));
    assert.ok(png.values > 4, 'the picture of the button is blank');
  });

  it('takes the element that moved with its window', async () => {
    const button = await driver.$('~calc_7_button');
    const before = readPng(await driver.takeElementScreenshot(button.elementId));
    await driver.setWindowRect(60, 40, null, null);
    const after = readPng(await driver.takeElementScreenshot(button.elementId));
    assert.deepEqual([after.width, after.height], [before.width, before.height]);
    assert.ok(after.values > 4, 'the picture of the button is blank after the move');
  });

  it('takes the window with its frame', async () => {
    const rect = await driver.setWindowRect(100, 60, 500, 700);
    const png = readPng((await driver.executeScript('linux: windowScreenshot', [])) as string);
    assert.deepEqual([png.width, png.height], [rect.width, rect.height]);
    assert.ok(png.values > 16, 'the picture of the window is blank');
  });

  it('takes the part of a window that is on the screen', async () => {
    const screen = await readScreenSize();
    const rect = await driver.setWindowRect(screen.width - 200, 100, 500, 400);
    const png = readPng((await driver.executeScript('linux: windowScreenshot', [])) as string);
    assert.deepEqual([png.width, png.height], [screen.width - rect.x, rect.height]);
  });
});
