import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import {CoordType} from '../../lib/atspi/index.js';
import {LinuxDriver} from '../../lib/driver.js';
import {HelperClient, resolveHelperPath} from '../../lib/helper/client.js';

const APP = 'gnome-calculator';
const TIMEOUT_MS = 30_000;

interface InputInfo {
  region: {width: number; height: number};
}

// The driver commands against a real KWin; GTK4 windows have no server-side decoration, so frame and client agree
describe('window geometry on KWin', {timeout: 120_000}, () => {
  let driver: LinuxDriver;
  let screen: {width: number; height: number};

  // The window follows a change a moment after the command returns, so what AT-SPI reports is awaited
  const getToolkitSize = async () => {
    const {atspi} = driver.requireApp();
    const [window] = await atspi.listWindows(driver.requireApp().appRef);
    const {width, height} = await atspi.getExtents(window.ref, CoordType.Screen);
    return {width, height};
  };
  const expectToolkitSize = async (expected: {width: number; height: number}) => {
    const deadline = Date.now() + 5000;
    let actual = await getToolkitSize();
    while ((actual.width !== expected.width || actual.height !== expected.height) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      actual = await getToolkitSize();
    }
    assert.deepEqual(actual, expected);
  };

  before(async () => {
    const path = resolveHelperPath();
    assert.ok(path, 'build the helper first (npm run build:helper), or point APPIUM_LINUX_HELPER to a build');
    const helper = HelperClient.start(path, {debug() {}, warn() {}} as any);
    try {
      screen = (await helper.request<InputInfo>('input.info')).region;
    } finally {
      await helper.stop();
    }
    driver = new LinuxDriver({} as any);
    await driver.createSession({
      alwaysMatch: {
        platformName: 'linux',
        'appium:automationName': 'Linux',
        'appium:appPath': APP,
        'appium:launchTimeout': TIMEOUT_MS,
      },
      firstMatch: [{}],
    } as any);
  });

  after(async () => await driver?.deleteSession());

  it('moves and resizes the window, and the toolkit follows', async () => {
    const rect = await driver.setWindowRect(100, 60, 500, 700);
    assert.deepEqual(rect, {x: 100, y: 60, width: 500, height: 700});
    assert.deepEqual(await driver.getWindowRect(), rect);
    await expectToolkitSize({width: 500, height: 700});
  });

  it('moves without resizing and resizes without moving', async () => {
    assert.deepEqual(await driver.setWindowRect(30, 40, null, null), {x: 30, y: 40, width: 500, height: 700});
    assert.deepEqual(await driver.setWindowRect(null, null, 520, 660), {x: 30, y: 40, width: 520, height: 660});
  });

  it('keeps the size that the application needs when it is asked for less', async () => {
    const rect = await driver.setWindowRect(null, null, 50, 50);
    assert.ok(rect.width > 50 && rect.height > 50, `the window was resized to ${rect.width}x${rect.height}`);
  });

  it('maximizes, fills the screen and returns to a given rect from either', async () => {
    assert.deepEqual(await driver.maximizeWindow(), {x: 0, y: 0, ...screen});
    assert.deepEqual(await driver.fullScreenWindow(), {x: 0, y: 0, ...screen});
    assert.deepEqual(await driver.setWindowRect(200, 100, 420, 640), {x: 200, y: 100, width: 420, height: 640});
    await driver.maximizeWindow();
    assert.deepEqual(await driver.setWindowRect(210, 110, 430, 650), {x: 210, y: 110, width: 430, height: 650});
  });

  it('minimizes the window and brings it back by maximizing', async () => {
    const before = await driver.getWindowRect();
    assert.deepEqual(await driver.minimizeWindow(), before);
    assert.deepEqual(await driver.maximizeWindow(), {x: 0, y: 0, ...screen});
  });

  it('refuses an empty size', async () => {
    await assert.rejects(async () => await driver.setWindowRect(null, null, 0, 100), {name: 'InvalidArgumentError'});
  });
});
