import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {errors} from 'appium/driver.js';

import {AtspiSession} from '../../lib/atspi/session.js';
import {matchWindow} from '../../lib/commands/window-match.js';
import {LinuxDriver} from '../../lib/driver.js';
import {HelperRequestError} from '../../lib/helper/client.js';
import {
  ACTIVATE_PROTOCOL,
  CLOSE_PROTOCOL,
  ERROR_INTERNAL,
  ERROR_INVALID_PARAMS,
  ERROR_METHOD_NOT_FOUND,
  ERROR_UNAVAILABLE,
  WINDOW_PROTOCOL,
} from '../../lib/helper/protocol.js';
import {HelperWindows} from '../../lib/helper/windows.js';
import type {CompositorWindow} from '../../lib/helper/windows.js';
import {FakeHelper, createHelperManager, createIdleHelperManager} from '../helpers/fake-helper.js';
import {FakeTransport, ROLE, STATE, createRef} from '../helpers/fake-transport.js';
import type {FakeNode} from '../helpers/fake-transport.js';

const PID = 4242;

function buildWindow(id: string, title: string, overrides: Partial<CompositorWindow> = {}): CompositorWindow {
  return {
    id,
    pid: PID,
    title,
    resourceClass: 'app',
    desktopFile: 'app',
    frame: {x: 100, y: 50, width: 400, height: 300},
    client: {x: 100, y: 50, width: 400, height: 300},
    popup: false,
    minimized: false,
    fullscreen: false,
    maximized: false,
    active: false,
    ...overrides,
  };
}

const SHOWN = [STATE.showing, STATE.visible];

const createWindowNodes = (names: string[]): FakeNode[] => [
  {path: '/root', role: ROLE.application, children: names.map((_, i) => `/w${i}`)},
  ...names.map((name, i) => ({path: `/w${i}`, role: ROLE.frame, name, stateBits: SHOWN})),
];

function createDriver(helper: FakeHelper, names = ['Main'], nodes = createWindowNodes(names)): LinuxDriver {
  const fake = new FakeTransport(nodes);
  const driver = new LinuxDriver({} as any);
  driver.atspi = new AtspiSession(fake, fake);
  driver.appRef = createRef('/root');
  driver.opts = {} as any;
  // The process of the application, which the compositor's windows are matched by
  (driver as any).appInfo = {ref: createRef('/root'), name: 'app', pid: PID};
  driver.isAppRunning = () => true;
  driver.helper = createHelperManager(helper);
  // The test transport has no extents, so every window reports the same
  driver.atspi.getExtents = async () => ({x: 0, y: 0, width: 400, height: 300});
  return driver;
}

describe('window geometry', () => {
  it('reports the frame that the compositor gives, with the screen position', async () => {
    const helper = new FakeHelper();
    helper.windows = [buildWindow('{1}', 'Main', {frame: {x: 7, y: 9, width: 410, height: 340}})];
    assert.deepEqual(await createDriver(helper).getWindowRect(), {x: 7, y: 9, width: 410, height: 340});
  });

  it('falls back to what the toolkit reports when the session has no window channel', async () => {
    const helper = new FakeHelper(new HelperRequestError('no channel', ERROR_UNAVAILABLE));
    assert.deepEqual(await createDriver(helper).getWindowRect(), {x: 0, y: 0, width: 400, height: 300});
  });

  it('falls back when the compositor window cannot be told from the others', async () => {
    const helper = new FakeHelper();
    helper.windows = [
      buildWindow('{1}', 'Main', {client: {x: 0, y: 0, width: 10, height: 10}}),
      buildWindow('{2}', 'Main', {client: {x: 0, y: 0, width: 20, height: 20}}),
    ];
    assert.deepEqual(await createDriver(helper).getWindowRect(), {x: 0, y: 0, width: 400, height: 300});
  });

  it('falls back to the toolkit, and says so, when the compositor fails in another way', async () => {
    const helper = new FakeHelper(new HelperRequestError('script error', ERROR_INTERNAL));
    const driver = createDriver(helper);
    const warnings: string[] = [];
    const debugs: string[] = [];
    driver.log.warn = (message: unknown) => void warnings.push(String(message));
    driver.log.debug = (message: unknown) => void debugs.push(String(message));
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(await driver.getWindowRect(), {x: 0, y: 0, width: 400, height: 300});
    }
    // The first failure is a warning, the repeats are not
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /script error/);
    assert.equal(debugs.filter((m) => /script error/.test(m)).length, 2);
  });

  it('asks AT-SPI for the size only when the title does not tell the windows apart', async () => {
    const helper = new FakeHelper();
    helper.windows = [buildWindow('{1}', 'Main')];
    const driver = createDriver(helper);
    let extents = 0;
    driver.atspi!.getExtents = async () => {
      extents++;
      return {x: 0, y: 0, width: 400, height: 300};
    };
    await driver.getWindowRect();
    assert.equal(extents, 0);
    helper.windows = [
      buildWindow('{1}', 'Main'),
      buildWindow('{2}', 'Main', {client: {x: 0, y: 0, width: 5, height: 5}}),
    ];
    await driver.getWindowRect();
    assert.equal(extents, 1);
  });

  it('moves and resizes after leaving the maximized, full screen and minimized states', async () => {
    const helper = new FakeHelper();
    helper.windows = [buildWindow('{1}', 'Main', {maximized: true, minimized: true})];
    const rect = await createDriver(helper).setWindowRect(20, null, 640, null);
    assert.deepEqual(rect, {x: 20, y: 50, width: 640, height: 300});
    assert.deepEqual(helper.requests, ['window.list 4242', 'window.update {1} false false false 20 640']);
    assert.equal(helper.windows[0].maximized, false);
    assert.equal(helper.windows[0].minimized, false);
  });

  it('activates a window, un-minimizes it and takes the focus from the others', async () => {
    const helper = new FakeHelper();
    helper.windows = [
      buildWindow('{1}', 'Main', {active: true}),
      buildWindow('{2}', 'Other', {minimized: true, pid: PID + 1}),
    ];
    const manager = createHelperManager(helper);
    const window = await manager.updateWindow('{2}', {activate: true});
    assert.deepEqual([window.active, window.minimized], [true, false]);
    assert.equal(helper.windows[0].active, false);
  });

  it('needs the activate protocol only for an activation', async () => {
    const helper = new FakeHelper();
    helper.protocol = WINDOW_PROTOCOL;
    helper.windows = [buildWindow('{1}', 'Main')];
    const manager = createHelperManager(helper);
    await manager.updateWindow('{1}', {maximized: true});
    await assert.rejects(
      async () => await manager.updateWindow('{1}', {activate: true}),
      new RegExp(`protocol ${WINDOW_PROTOCOL}.*needs ${ACTIVATE_PROTOCOL}`),
    );
    assert.deepEqual(helper.requests, ['window.update {1} true']);
  });

  it('maximizes, minimizes and fills the screen', async () => {
    const helper = new FakeHelper();
    helper.windows = [buildWindow('{1}', 'Main', {minimized: true})];
    const driver = createDriver(helper);
    await driver.maximizeWindow();
    assert.deepEqual(
      [helper.windows[0].maximized, helper.windows[0].minimized, helper.windows[0].fullscreen],
      [true, false, false],
    );
    await driver.fullScreenWindow();
    assert.equal(helper.windows[0].fullscreen, true);
    await driver.minimizeWindow();
    assert.equal(helper.windows[0].minimized, true);
  });

  it('reports a session without a window channel as unsupported when it is asked to change a window', async () => {
    const helper = new FakeHelper(new HelperRequestError('GNOME has none', ERROR_UNAVAILABLE));
    const driver = createDriver(helper);
    for (const change of [
      () => driver.setWindowRect(1, 1, 300, 300),
      () => driver.maximizeWindow(),
      () => driver.minimizeWindow(),
      () => driver.fullScreenWindow(),
    ]) {
      await assert.rejects(change, /GNOME has none/);
    }
  });

  it('refuses values that are not whole numbers before it asks the compositor', async () => {
    const driver = createDriver(new FakeHelper());
    driver.helper = createIdleHelperManager();
    await assert.rejects(async () => await driver.setWindowRect(1.5, null, null, null), /'x' must be a whole number/);
    await assert.rejects(
      async () => await driver.setWindowRect(null, null, NaN, null),
      /'width' must be a whole number/,
    );
    await assert.rejects(async () => await driver.setWindowRect(null, null, 0, 100), {name: 'InvalidArgumentError'});
    await assert.rejects(async () => await driver.setWindowRect(null, null, 100, -1), /'height' must be at least 1/);
  });

  it('reports a window that closed in between as gone', async () => {
    const helper = new FakeHelper();
    helper.windows = [buildWindow('{1}', 'Main')];
    const driver = createDriver(helper);
    const gone = driver.helper.updateWindow('{2}', {minimized: true});
    await assert.rejects(gone, /The window is gone/);
  });

  it('turns the errors of the helper into W3C errors', async () => {
    const invalid = new HelperWindows({
      request: async () => {
        throw new HelperRequestError('width must be at least 1', ERROR_INVALID_PARAMS);
      },
    });
    await assert.rejects(invalid.update('{1}', {width: 0}), {name: 'InvalidArgumentError'});
  });
});

describe('closing a window', () => {
  const createClosingDriver = () => {
    const helper = new FakeHelper();
    helper.windows = [buildWindow('{1}', 'Main'), buildWindow('{2}', 'Other')];
    const driver = createDriver(helper, ['Main', 'Other']);
    // The toolkit drops the windows that the compositor no longer has
    const listWindows = driver.atspi!.listWindows.bind(driver.atspi);
    driver.atspi!.listWindows = async (appRef) =>
      (await listWindows(appRef)).filter((w) => helper.windows.some((c) => c.title === w.name));
    return {driver, helper};
  };

  it('closes the selected window and returns the handles of the others', async () => {
    const {driver, helper} = createClosingDriver();
    const [main, other] = await driver.getWindowHandles();
    await driver.setWindow(other);
    assert.deepEqual(await driver.closeWindow(), [main]);
    assert.ok(helper.requests.includes('window.close {2}'));
    await assert.rejects(async () => await driver.getWindowHandle(), {name: 'NoSuchWindowError'});
  });

  it('leaves no current window after closing one that was not selected', async () => {
    const {driver} = createClosingDriver();
    const [, other] = await driver.getWindowHandles();
    assert.deepEqual(await driver.closeWindow(), [other]);
    await assert.rejects(async () => await driver.closeWindow(), {name: 'NoSuchWindowError'});
    await driver.setWindow(other);
    assert.deepEqual(await driver.closeWindow(), []);
  });

  it('does not close another window for one that the toolkit goes on showing', async () => {
    const helper = new FakeHelper();
    helper.windows = [buildWindow('{1}', 'Main'), buildWindow('{2}', 'Other')];
    const driver = createDriver(helper, ['Main', 'Other']);
    const [, other] = await driver.getWindowHandles();
    assert.deepEqual(await driver.closeWindow(), [other]);
    await assert.rejects(async () => await driver.closeWindow(), /window was closed/);
    assert.deepEqual(
      helper.windows.map((w) => w.title),
      ['Other'],
    );
  });

  // Qt keeps a closed window that it does not destroy: without a title, and not showing
  const createKeepingDriver = () => {
    const helper = new FakeHelper();
    helper.windows = [buildWindow('{1}', 'Main'), buildWindow('{2}', 'Other')];
    const nodes = createWindowNodes(['Main', 'Other']);
    const driver = createDriver(helper, [], nodes);
    const hide = () => Object.assign(nodes[1], {name: '', stateBits: []});
    const show = () => Object.assign(nodes[1], {name: 'Main', stateBits: SHOWN});
    const close = driver.helper.closeWindow.bind(driver.helper);
    driver.helper.closeWindow = async (id) => {
      const closed = await close(id);
      if (closed) {
        hide();
      }
      return closed;
    };
    return {driver, helper, hide, show};
  };

  it('treats a closed window that the toolkit keeps hidden as gone', async () => {
    const {driver, helper} = createKeepingDriver();
    const [main, other] = await driver.getWindowHandles();
    await driver.setWindow(main);
    assert.deepEqual(await driver.closeWindow(), [other]);
    assert.deepEqual(await driver.getWindowHandles(), [other]);
    for (const command of [
      () => driver.setWindow(main),
      () => driver.closeWindow(),
      () => driver.getWindowHandle(),
      () => driver.findElement('accessibility id', 'any'),
      () => driver.getPageSource(),
    ]) {
      await assert.rejects(command, {name: 'NoSuchWindowError'});
    }
    assert.equal(helper.windows.length, 1);
  });

  it('lists a closed window again once the application shows it again', async () => {
    const {driver, helper, show} = createKeepingDriver();
    const handles = await driver.getWindowHandles();
    await driver.closeWindow();
    show();
    helper.windows.push(buildWindow('{3}', 'Main'));
    assert.deepEqual(await driver.getWindowHandles(), handles);
    assert.equal(await driver.getWindowHandle(), handles[0]);
  });

  it('does not act on another window for one that the application hid itself', async () => {
    const {driver, helper, hide} = createKeepingDriver();
    const [main] = await driver.getWindowHandles();
    await driver.setWindow(main);
    hide();
    helper.windows.shift();
    const element = driver.elements.register(createRef('/w0'));
    const app = {ref: createRef('/root'), name: 'app', pid: PID};
    for (const command of [
      () => driver.closeWindow(),
      () => driver.getWindowRect(),
      () => driver.setWindowRect(1, 1, 300, 300),
      () => driver.maximizeWindow(),
      () => driver.minimizeWindow(),
      () => driver.fullScreenWindow(),
      () => driver.getCompositorWindow(),
      () => driver.getWindowOrigin(),
      () => driver.getElementWindowOrigin(element),
      () => driver.activateApplicationWindow(app),
    ]) {
      await assert.rejects(command, /The window is hidden/);
    }
    assert.deepEqual(helper.requests, []);
  });

  it('takes a window on the screen before a hidden one when none is selected', async () => {
    const {driver, hide} = createKeepingDriver();
    const [, other] = await driver.getWindowHandles();
    hide();
    assert.equal(await driver.getWindowHandle(), other);
  });

  it('matches a window that is shown again by any title, as before it was closed', async () => {
    const {driver, helper, show} = createKeepingDriver();
    await driver.closeWindow();
    show();
    helper.windows = [buildWindow('{3}', 'Main - App')];
    await driver.maximizeWindow();
    assert.equal(helper.windows[0].maximized, true);
  });

  it('returns no handles once the application has exited as asked', async () => {
    const {driver} = createClosingDriver();
    const [, other] = await driver.getWindowHandles();
    await driver.closeWindow();
    await driver.setWindow(other);
    assert.deepEqual(await driver.closeWindow(), []);
    driver.isAppRunning = () => false;
    assert.deepEqual(await driver.getWindowHandles(), []);
    await assert.rejects(async () => await driver.getWindowHandle(), /has exited/);
  });

  it('still reports an application that exited without being asked', async () => {
    const {driver} = createClosingDriver();
    await driver.closeWindow();
    driver.isAppRunning = () => false;
    await assert.rejects(async () => await driver.getWindowHandles(), /has exited/);
  });

  it('keeps a window that the application does not close', async () => {
    const {driver, helper} = createClosingDriver();
    helper.refusesClose = true;
    const handles = await driver.getWindowHandles();
    assert.deepEqual(await driver.closeWindow(), handles);
    // It stays the current one, so that a later close does not move on to another window
    assert.equal(await driver.getWindowHandle(), handles[0]);
    assert.ok(driver.currentWindowRef);
  });

  it('needs a helper that can close', async () => {
    const {driver, helper} = createClosingDriver();
    helper.protocol = CLOSE_PROTOCOL - 1;
    await assert.rejects(async () => await driver.closeWindow(), {name: 'UnsupportedOperationError'});
    assert.equal(helper.windows.length, 2);
  });

  it('reports a GNOME Shell extension that cannot close as unsupported', async () => {
    const windows = new HelperWindows({
      request: async () => {
        throw new HelperRequestError('the loaded extension has no Close', ERROR_METHOD_NOT_FOUND);
      },
    });
    await assert.rejects(windows.close('{1}'), {name: 'UnsupportedOperationError'});
  });

  it('reports a session without a window channel as unsupported', async () => {
    const driver = createDriver(new FakeHelper(new HelperRequestError('GNOME has none', ERROR_UNAVAILABLE)));
    await assert.rejects(async () => await driver.closeWindow(), /GNOME has none/);
  });
});

describe('matching the windows of the compositor', () => {
  const main = buildWindow('{1}', 'Main');
  const other = buildWindow('{2}', 'Other');
  const popup = buildWindow('{3}', 'Main', {popup: true});

  it('takes the window with the title and ignores transient ones', () => {
    assert.deepEqual(matchWindow([popup, other, main], 'Main', null), {window: main});
  });

  it('takes the only window of the application when the title differs', () => {
    assert.deepEqual(matchWindow([popup, main], 'Renamed', null), {window: main});
  });

  it('tells windows with one title apart by their size', () => {
    const small = buildWindow('{4}', 'Doc', {client: {x: 0, y: 0, width: 100, height: 80}});
    const large = buildWindow('{5}', 'Doc', {client: {x: 0, y: 0, width: 200, height: 160}});
    assert.deepEqual(matchWindow([small, large], 'Doc', {width: 200, height: 160}), {window: large});
    assert.ok('problem' in matchWindow([small, large], 'Doc', {width: 1, height: 1}));
    // Without a size the caller is told that one would help
    const unknown = matchWindow([small, large], 'Doc', null);
    assert.ok('problem' in unknown && unknown.ambiguous);
    const wrong = matchWindow([small, large], 'Doc', {width: 1, height: 1});
    assert.ok('problem' in wrong && !wrong.ambiguous);
  });

  it('gives a reason when no title fits among several windows', () => {
    const result = matchWindow([main, other], 'Gone', null);
    assert.ok('problem' in result && /no window titled 'Gone'/.test(result.problem));
  });
});

describe('the helper that is not installed', () => {
  it('lets getWindowRect fall back, because the helper is optional', async () => {
    const driver = createDriver(new FakeHelper());
    driver.helper = createIdleHelperManager();
    driver.helper.listWindows = async () => {
      throw new errors.UnsupportedOperationError('The native helper is not installed');
    };
    assert.deepEqual(await driver.getWindowRect(), {x: 0, y: 0, width: 400, height: 300});
  });
});
