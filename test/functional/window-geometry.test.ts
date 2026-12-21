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

// The headless session runs GNOME Shell with the window extension of the driver, which is how Mutter's windows are read
describe('window geometry on GNOME Shell', {timeout: TEST_TIMEOUT}, () => {
  let driver: Browser;

  // A full screen window fills the screen, whatever its size; this changes the window, so ask after the rest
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

  it('reports where the window is on the screen', async () => {
    const rect = await driver.getWindowRect();
    assert.ok(rect.width > 0 && rect.height > 0, `the window is ${rect.width}x${rect.height}`);
    const screen = await readScreenSize();
    assert.ok(rect.x + rect.width <= screen.width && rect.y + rect.height <= screen.height, JSON.stringify(rect));
  });

  it('lists the monitor that the screen size comes from', async () => {
    const displays = (await driver.executeScript('linux: listDisplays', [])) as Array<{
      id: string;
      rect: {x: number; y: number; width: number; height: number};
      scale: number;
      primary: boolean;
    }>;
    const screen = await readScreenSize();
    assert.equal(displays.length, 1, JSON.stringify(displays));
    assert.deepEqual(displays[0].rect, {x: 0, y: 0, ...screen});
    assert.ok(displays[0].id && displays[0].scale >= 1 && displays[0].primary);
  });

  it('moves and resizes the window', async () => {
    assert.deepEqual(await driver.setWindowRect(100, 60, 500, 700), {x: 100, y: 60, width: 500, height: 700});
    assert.deepEqual(await driver.getWindowRect(), {x: 100, y: 60, width: 500, height: 700});
    assert.deepEqual(await driver.setWindowRect(30, 40, null, null), {x: 30, y: 40, width: 500, height: 700});
  });

  it('maximizes, fills the screen and returns to a given rect from either', async () => {
    const screen = await readScreenSize();
    const maximized = await driver.maximizeWindow();
    assert.equal(maximized.width, screen.width);
    assert.ok(maximized.height <= screen.height && maximized.height > screen.height / 2, JSON.stringify(maximized));
    assert.deepEqual(await driver.fullscreenWindow(), {x: 0, y: 0, width: screen.width, height: screen.height});
    assert.deepEqual(await driver.setWindowRect(200, 100, 420, 640), {x: 200, y: 100, width: 420, height: 640});
    await driver.maximizeWindow();
    assert.deepEqual(await driver.setWindowRect(210, 110, 430, 650), {x: 210, y: 110, width: 430, height: 650});
  });

  it('keeps the size that the window had when a move leaves the maximized state', async () => {
    await driver.setWindowRect(100, 60, 500, 700);
    await driver.maximizeWindow();
    assert.deepEqual(await driver.setWindowRect(50, 50, null, null), {x: 50, y: 50, width: 500, height: 700});
  });

  it('returns to the rect that the window had when it is restored without a rect', async () => {
    await driver.setWindowRect(100, 60, 500, 700);
    await driver.maximizeWindow();
    assert.deepEqual(await driver.setWindowRect(null, null, null, null), {x: 100, y: 60, width: 500, height: 700});
    await driver.fullscreenWindow();
    assert.deepEqual(await driver.setWindowRect(null, null, null, null), {x: 100, y: 60, width: 500, height: 700});
  });

  it('closes the window, which ends the application', async () => {
    // WebdriverIO ends the session by itself when no window is left, so the command is sent without it
    const response = await fetch(`http://${HOST}:${PORT}/session/${driver.sessionId}/window`, {method: 'DELETE'});
    assert.deepEqual(await response.json(), {value: []});
    const deadline = Date.now() + 5000;
    // 1 is "not running", see `queryAppState`
    const readState = async () =>
      ((await driver.executeScript('linux: queryAppState', [{appPath: TEST_APP}])) as {state: number}).state;
    let state = await readState();
    while (state !== 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      state = await readState();
    }
    assert.equal(state, 1);
  });

  it('minimizes the window and brings it back by maximizing', async () => {
    await driver.setWindowRect(100, 60, 500, 700);
    assert.deepEqual(await driver.minimizeWindow(), {x: 100, y: 60, width: 500, height: 700});
    const maximized = await driver.maximizeWindow();
    assert.equal(maximized.width, (await readScreenSize()).width);
  });
});
