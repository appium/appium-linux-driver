import assert from 'node:assert/strict';
import {afterEach, describe, it} from 'node:test';

import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {HOST, PORT, TEST_APP, TEST_TIMEOUT} from '../utils.js';

const BASE_CAPS = {platformName: 'linux', 'appium:automationName': 'Linux'};
const NOT_RUNNING = 1;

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
    assert.equal(await run('queryAppState', {appPath: TEST_APP}), NOT_RUNNING);

    await run('launchApp', {appPath: TEST_APP});
    assert.match(await driver!.getPageSource(), /accessibility-id="calc_7_button"/);
    assert.ok([3, 4].includes((await run('queryAppState')) as number));
  });

  it('terminates the application under test, and launches it again', async () => {
    await startSession({'appium:appPath': TEST_APP});
    assert.equal(await run('terminateApp'), true);
    await assert.rejects(async () => await driver!.getPageSource(), /no application under test/);
    assert.equal(await run('terminateApp', {appPath: TEST_APP}), false);
    assert.equal(await run('queryAppState', {appPath: TEST_APP}), NOT_RUNNING);

    await run('launchApp', {appPath: TEST_APP});
    assert.match(await driver!.getPageSource(), /accessibility-id="calc_7_button"/);
  });

  it('activates a running app instead of starting another one', async () => {
    await startSession({'appium:appPath': TEST_APP});
    const before = await listPids(driver!);
    await run('launchApp', {appPath: TEST_APP});
    await run('activateApp', {appPath: TEST_APP});
    assert.deepEqual(await listPids(driver!), before);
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
