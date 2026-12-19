import assert from 'node:assert/strict';
import {afterEach, describe, it} from 'node:test';

import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {HOST, PORT, TEST_APP, TEST_TIMEOUT} from '../utils.js';

const BASE_CAPS = {platformName: 'linux', 'appium:automationName': 'Linux'};
const NOT_RUNNING = 1;
const FOREGROUND = 4;

describe('LinuxDriver - app management', {timeout: TEST_TIMEOUT}, () => {
  let driver: Browser | null = null;

  const startSession = async (caps: Record<string, unknown> = {}) => {
    driver = await remote({
      hostname: HOST,
      port: PORT,
      capabilities: {...BASE_CAPS, ...caps} as WebdriverIO.Capabilities,
      logLevel: 'error',
    });
    return driver;
  };
  const run = async (method: string, params: Record<string, unknown> = {}) =>
    await driver!.execute(`linux: ${method}`, params);

  afterEach(async () => {
    try {
      await driver?.deleteSession();
    } finally {
      driver = null;
    }
  });

  it('starts without an application and launches one on demand', async () => {
    await startSession();
    await assert.rejects(async () => await driver!.getPageSource(), /no application under test/);
    assert.deepEqual(await run('queryAppState', {appPath: TEST_APP}), {state: NOT_RUNNING, windows: []});

    const {windows} = (await run('launchApp', {appPath: TEST_APP})) as {windows: string[]};
    assert.match(await driver!.getPageSource(), /accessibility-id="calc_7_button"/);
    // The handles are those of the window commands
    assert.deepEqual(windows, await driver!.getWindowHandles());
    await driver!.switchToWindow(windows[0]);
    const {state, windows: described} = (await run('queryAppState')) as {state: number; windows: {handle: string}[]};
    assert.ok([3, 4].includes(state));
    assert.deepEqual(
      described.map((w) => w.handle),
      windows,
    );
  });

  it('terminates the application under test, and launches it again', async () => {
    await startSession({'appium:appPath': TEST_APP});
    const handles = await driver!.getWindowHandles();
    assert.deepEqual(await run('terminateApp'), {terminated: true, windows: handles});
    await assert.rejects(async () => await driver!.getPageSource(), /no application under test/);
    assert.deepEqual(await run('terminateApp', {appPath: TEST_APP}), {terminated: false, windows: []});
    assert.equal(((await run('queryAppState', {appPath: TEST_APP})) as {state: number}).state, NOT_RUNNING);

    await run('launchApp', {appPath: TEST_APP});
    assert.match(await driver!.getPageSource(), /accessibility-id="calc_7_button"/);
  });

  it('activates a running app instead of starting another one, and tells that it has the focus', async () => {
    await startSession({'appium:appPath': TEST_APP});
    const before = await listPids(driver!);
    await run('launchApp', {appPath: TEST_APP});
    const {windows} = (await run('activateApp', {appPath: TEST_APP})) as {windows: string[]};
    assert.deepEqual(await listPids(driver!), before);
    assert.deepEqual(windows, await driver!.getWindowHandles());
    // The compositor knows the active window, which a headless GTK 4 app does not report itself
    const {state, windows: described} = (await run('queryAppState')) as {
      state: number;
      windows: {active: boolean; minimized: boolean; maximized?: boolean; displayId?: string}[];
    };
    assert.equal(state, FOREGROUND);
    assert.equal(described[0].active, true);
    assert.equal(typeof described[0].maximized, 'boolean');
    const displays = (await run('listDisplays')) as {id: string}[];
    assert.ok(
      displays.some((d) => d.id === described[0].displayId),
      `${described[0].displayId} is no display`,
    );
  });

  it('attaches to the running app with noReset', async () => {
    await startSession({'appium:appPath': TEST_APP});
    const before = await listPids(driver!);
    const second = await remote({
      hostname: HOST,
      port: PORT,
      capabilities: {...BASE_CAPS, 'appium:appPath': TEST_APP, 'appium:noReset': true} as WebdriverIO.Capabilities,
      logLevel: 'error',
    });
    try {
      assert.deepEqual(await listPids(second), before);
    } finally {
      await second.deleteSession();
    }
  });

  it('reports an application that exited', async () => {
    // The shell of the session is on the bus too, so the app is what appears with it
    await startSession();
    const before = await listPids(driver!);
    await run('launchApp', {appPath: TEST_APP});
    const [pid] = (await listPids(driver!)).filter((p) => !before.includes(p));
    process.kill(pid, 'SIGKILL');
    await assert.rejects(async () => await driver!.getPageSource(), /has exited/);
    await run('launchApp', {appPath: TEST_APP});
    assert.match(await driver!.getPageSource(), /accessibility-id="calc_7_button"/);
  });
});

async function listPids(browser: Browser): Promise<number[]> {
  const apps = (await browser.execute('linux: listApplications', {})) as {pid: number}[];
  return apps.map((a) => a.pid).sort((a, b) => a - b);
}
