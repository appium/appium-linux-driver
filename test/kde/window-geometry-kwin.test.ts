import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';
import {existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, describe, it} from 'node:test';

import {ConditionUnmetError, waitForCondition} from 'asyncbox';

import {launchApp, terminateApp} from '../../lib/atspi/app.js';
import {AtspiSession, CoordType} from '../../lib/atspi/index.js';
import {LinuxDriver} from '../../lib/driver.js';
import {HelperClient, resolveHelperPath} from '../../lib/helper/client.js';

const APP = 'gnome-calculator';
const TIMEOUT_MS = 30_000;

type Rect = {x: number; y: number; width: number; height: number};

// The driver commands against a real KWin; GTK4 windows have no server-side decoration, so frame and client agree
describe('window geometry on KWin', {timeout: 120_000}, () => {
  let driver: LinuxDriver;
  let displays: Rect[];

  // The window follows a change a moment after the command returns, so what AT-SPI reports is awaited
  const getToolkitSize = async () => {
    const {atspi} = driver.requireApp();
    const [window] = await atspi.listWindows(driver.requireApp().appRef);
    const {width, height} = await atspi.getExtents(window.ref, CoordType.Screen);
    return {width, height};
  };
  const expectToolkitSize = async (expected: {width: number; height: number}) => {
    let actual: {width: number; height: number} | undefined;
    const isExpected = async () => {
      actual = await getToolkitSize();
      return actual.width === expected.width && actual.height === expected.height;
    };
    await waitForCondition(isExpected, {waitMs: 5000, intervalMs: 50}).catch((e) => {
      if (!ConditionUnmetError.is(e)) {
        throw e;
      }
    });
    assert.deepEqual(actual, expected);
  };

  // The monitor that has the middle of the window; the window may be on any monitor of the session
  const monitorOf = (rect: Rect): Rect => {
    const [cx, cy] = [rect.x + rect.width / 2, rect.y + rect.height / 2];
    const monitor = displays.find((d) => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height);
    assert.ok(monitor, `no monitor has the middle of ${JSON.stringify(rect)}`);
    return monitor;
  };
  // A maximized window leaves out what the desktop keeps for itself, such as a panel; a full screen window does not
  const assertFillsWorkArea = (rect: Rect) => {
    const m = monitorOf(rect);
    const inside =
      rect.x >= m.x && rect.y >= m.y && rect.x + rect.width <= m.x + m.width && rect.y + rect.height <= m.y + m.height;
    assert.ok(inside && rect.width * rect.height >= 0.85 * m.width * m.height, JSON.stringify(rect));
  };

  before(async () => {
    const path = resolveHelperPath();
    assert.ok(path, 'build the helper first (npm run build:helper), or point APPIUM_LINUX_HELPER to a build');
    const helper = HelperClient.start(path, {debug() {}, warn() {}} as any);
    try {
      displays = (await helper.request<{displays: Array<{rect: Rect}>}>('display.list')).displays.map((d) => d.rect);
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
    assertFillsWorkArea(await driver.maximizeWindow());
    const fullScreen = await driver.fullScreenWindow();
    const {x, y, width, height} = monitorOf(fullScreen);
    assert.deepEqual(fullScreen, {x, y, width, height});
    assert.deepEqual(await driver.setWindowRect(200, 100, 420, 640), {x: 200, y: 100, width: 420, height: 640});
    await driver.maximizeWindow();
    assert.deepEqual(await driver.setWindowRect(210, 110, 430, 650), {x: 210, y: 110, width: 430, height: 650});
  });

  it('minimizes the window and brings it back by maximizing', async () => {
    const before = await driver.getWindowRect();
    assert.deepEqual(await driver.minimizeWindow(), before);
    assertFillsWorkArea(await driver.maximizeWindow());
  });

  it('refuses an empty size', async () => {
    await assert.rejects(async () => await driver.setWindowRect(null, null, 0, 100), {name: 'InvalidArgumentError'});
  });
});

const busctl = (...args: string[]): string => execFileSync('busctl', ['--user', ...args], {encoding: 'utf8'}).trim();
const KWIN_SCRIPTING = ['call', 'org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting'];

describe('the scripts that the helper loads into KWin', {timeout: 120_000}, () => {
  let helper: HelperClient;
  let dir: string;
  let app: ChildProcess;
  let session: AtspiSession;

  const loadUserScript = (name: string): number => {
    const path = join(dir, `${name}.js`);
    writeFileSync(path, 'workspace.windowAdded.connect(function () {});');
    const id = Number(busctl(...KWIN_SCRIPTING, 'loadScript', 'ss', path, name).split(' ')[1]);
    busctl('call', 'org.kde.KWin', `/Scripting/Script${id}`, 'org.kde.kwin.Script', 'run');
    return id;
  };
  const isLoaded = (name: string): boolean => busctl(...KWIN_SCRIPTING, 'isScriptLoaded', 's', name).endsWith('true');

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'kwin-scripts-'));
    session = await AtspiSession.connect();
    await session.enableAccessibility();
    app = launchApp({command: APP});
    await new Promise<void>((resolve, reject) => {
      app.once('spawn', () => resolve());
      app.once('error', reject);
    });
    await session.waitForApplication(app.pid as number, TIMEOUT_MS);
    helper = HelperClient.start(resolveHelperPath() as string, {debug() {}, warn() {}} as any);
  });

  after(async () => {
    await helper?.stop();
    await terminateApp(app);
    session?.close();
    rmSync(dir, {recursive: true, force: true});
  });

  const countWindows = async (): Promise<number> =>
    (await helper.request<{windows: unknown[]}>('window.list', {pid: app.pid})).windows.length;

  it('still run after a script that is loaded elsewhere was unloaded', async () => {
    // KWin numbers a script by the count of the loaded ones, so the next one gets the number of the last
    const names = ['appium-test-a', 'appium-test-b', 'appium-test-c'];
    names.forEach(loadUserScript);
    try {
      busctl(...KWIN_SCRIPTING, 'unloadScript', 's', 'appium-test-b');
      assert.equal(await countWindows(), 1);
      assert.equal(await countWindows(), 1);
    } finally {
      for (const name of names) {
        busctl(...KWIN_SCRIPTING, 'unloadScript', 's', name);
      }
    }
  });

  it('leave nothing behind, and a helper that was killed leaves nothing for the next one', async () => {
    const runtime = process.env.XDG_RUNTIME_DIR as string;
    const stale = 'appium-linux-window-999999-deadbeef';
    const file = join(runtime, `${stale}.js`);
    writeFileSync(file, 'workspace.windowAdded.connect(function () {});');
    busctl(...KWIN_SCRIPTING, 'loadScript', 'ss', file, stale);
    assert.ok(isLoaded(stale));
    // The helper sweeps when it connects to KWin, which is at the first window request
    const fresh = HelperClient.start(resolveHelperPath() as string, {debug() {}, warn() {}} as any);
    try {
      await fresh.request('window.list', {pid: app.pid});
    } finally {
      await fresh.stop();
    }
    assert.equal(isLoaded(stale), false);
    assert.equal(existsSync(file), false);
    // A helper that lives keeps its script working, and no script files stay
    assert.equal(await countWindows(), 1);
    assert.equal(
      readdirSync(runtime).filter((f) => f.startsWith('appium-linux-window-') && !f.endsWith('.lock')).length,
      0,
    );
    // A helper that is stopped by a signal leaves its lock file, which the next sweep removes
    assert.ok(readdirSync(runtime).some((f) => f.endsWith('.lock')));
  });
});
