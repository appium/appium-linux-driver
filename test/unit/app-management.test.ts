import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {errors} from 'appium/driver.js';

import {AppManager, isApplicationRunning, readAppTarget, readLaunchOptions} from '../../lib/atspi/index.js';
import type {AppInfo} from '../../lib/atspi/index.js';
import {AtspiSession} from '../../lib/atspi/session.js';
import {LinuxDriver} from '../../lib/driver.js';
import type {DisplayInfo} from '../../lib/helper/display.js';
import type {CompositorWindow} from '../../lib/helper/windows.js';
import {getProcessStartTime, isProcessAlive, isProcessGroupAlive} from '../../lib/utils/index.js';
import {FakeHelper, createHelperManager} from '../helpers/fake-helper.js';
import {FakeTransport, ROLE, createRef} from '../helpers/fake-transport.js';

const PID = 4242;
const LINUX = process.platform === 'linux';

interface Setup {
  driver: LinuxDriver;
  helper: FakeHelper;
  /** What the AT-SPI registry lists: the apps that `findApplication` matches */
  registered: AppInfo[];
  launches: number[];
}

/** A session with no application under test, whose AT-SPI bus lists `registered` and starts apps as `sleep` does */
function createSession(): Setup {
  const fake = new FakeTransport([{path: '/root', role: ROLE.application}]);
  const driver = new LinuxDriver({} as any);
  const atspi = new AtspiSession(fake, fake);
  const registered: AppInfo[] = [];
  const launches: number[] = [];
  atspi.findApplication = async (matches) => {
    for (const app of registered) {
      if (await matches(app)) {
        return app;
      }
    }
    return null;
  };
  atspi.waitForApplication = async (pid) => {
    launches.push(pid);
    const info = {ref: createRef(`/app${pid}`), name: `app ${pid}`, pid};
    registered.push(info);
    return info;
  };
  atspi.waitForStableTree = async () => 1;
  driver.atspi = atspi;
  driver.apps = new AppManager(atspi, driver.log);
  driver.opts = {} as any;
  driver.isAppRunning = () => true;
  const helper = new FakeHelper();
  driver.helper = createHelperManager(helper);
  return {driver, helper, registered, launches};
}

function buildCompositorWindow(id: string, title: string, overrides: Partial<CompositorWindow> = {}): CompositorWindow {
  const rect = {x: 0, y: 0, width: 10, height: 10};
  return {
    id,
    pid: PID,
    title,
    resourceClass: 'app',
    desktopFile: 'app',
    frame: rect,
    client: rect,
    popup: false,
    minimized: false,
    fullscreen: false,
    maximized: false,
    active: false,
    ...overrides,
  };
}

function register(setup: Setup, pid = PID): AppInfo {
  const info = {ref: createRef('/root'), name: 'app', pid};
  setup.registered.push(info);
  return info;
}

describe('app target', () => {
  it('reads either an executable or a process', () => {
    assert.deepEqual(readAppTarget({appPath: 'gedit'}), {appPath: 'gedit'});
    assert.deepEqual(readAppTarget({processId: 12}), {processId: 12});
    assert.equal(readAppTarget({}), null);
  });

  it('refuses both, and values of the wrong type', () => {
    for (const source of [
      {appPath: 'a', processId: 1},
      {appPath: ''},
      {appPath: 3},
      {processId: '1'},
      {processId: 0},
      {processId: 1.5},
    ]) {
      assert.throws(() => readAppTarget(source), errors.InvalidArgumentError, JSON.stringify(source));
    }
  });

  it('reads the launch options', () => {
    assert.deepEqual(readLaunchOptions({arguments: ['-x'], environment: {A: 'b'}}), {
      arguments: ['-x'],
      environment: {A: 'b'},
    });
    assert.deepEqual(readLaunchOptions({}), {arguments: undefined, environment: undefined});
    assert.throws(() => readLaunchOptions({arguments: ['a', 1]}), /array of strings/);
    assert.throws(() => readLaunchOptions({arguments: 'a'}), /array of strings/);
    assert.throws(() => readLaunchOptions({environment: {A: 1}}), /string values/);
  });
});

describe('application under test', () => {
  it('fails the commands that need the app when the session has none', async () => {
    const {driver} = createSession();
    assert.throws(() => driver.requireApp(), /no application under test.*linux: launchApp/);
    assert.ok(driver.requireSession());
    await assert.rejects(async () => await driver.getPageSource(), errors.UnknownError);
    driver.atspi!.listApplications = async () => [];
    assert.deepEqual(await driver.linuxListApplications(), []);
  });

  it('says that the app has exited, instead of failing in D-Bus', () => {
    const {driver} = createSession();
    driver.setApplication({ref: createRef('/root'), name: 'app', pid: PID});
    assert.equal(driver.requireApp().appPid, PID);
    driver.isAppRunning = () => false;
    assert.throws(() => driver.requireApp(), /process 4242\) has exited/);
  });

  it('forgets the elements and the window of the previous app when it changes', () => {
    const {driver} = createSession();
    driver.setApplication({ref: createRef('/root'), name: 'app', pid: PID});
    const id = driver.elements.register(createRef('/root'));
    driver.currentWindowRef = createRef('/w');
    driver.setApplication({ref: createRef('/other'), name: 'other', pid: PID + 1});
    assert.equal(driver.currentWindowRef, null);
    assert.throws(() => driver.elements.resolve(id));
  });
});

describe('linux: launchApp', () => {
  it('needs an app to launch', async () => {
    await assert.rejects(async () => await createSession().driver.linuxLaunchApp(), /Either 'appPath' or 'processId'/);
    await assert.rejects(
      async () => await createSession().driver.linuxLaunchApp('sleep', PID),
      errors.InvalidArgumentError,
    );
  });

  it('starts the app and makes it the application under test', async () => {
    const setup = createSession();
    const {driver} = setup;
    try {
      await driver.linuxLaunchApp('sleep', undefined, ['30']);
      assert.equal(setup.launches.length, 1);
      assert.equal(driver.getApplication()?.pid, setup.launches[0]);
      assert.deepEqual(driver.requireApp().appRef, driver.getApplication()?.ref);
      // A fresh app needs no activation
      assert.deepEqual(setup.helper.requests, []);
    } finally {
      await driver.apps?.shutdown(true);
    }
  });

  it('attaches to a process', async () => {
    const setup = createSession();
    setup.driver.atspi!.listWindows = async () => [];
    await setup.driver.linuxLaunchApp(undefined, PID);
    assert.equal(setup.driver.getApplication()?.pid, PID);
  });

  it('activates a running app instead of starting it', async () => {
    const setup = createSession();
    const info = register(setup);
    setup.driver.atspi!.listWindows = async () => [
      {ref: createRef('/w'), handle: 'h', name: 'Main', active: false, minimized: false} as any,
    ];
    setup.helper.windows = [buildCompositorWindow('{1}', 'Main', {minimized: true})];
    // sleep is not what is registered; matching is by the executable of the process, which a fake pid has not
    (setup.driver.apps as any).findByExecutable = async () => info;
    assert.deepEqual(await setup.driver.linuxLaunchApp('sleep', undefined, ['30']), {windows: ['h']});
    assert.equal(setup.launches.length, 0);
    assert.equal(setup.driver.getApplication(), info);
    assert.deepEqual(setup.helper.requests, ['window.list 4242', 'window.update {1} true']);
    assert.equal(setup.helper.windows[0].active, true);
  });

  it('keeps going when the app cannot be brought to the front', async () => {
    const setup = createSession();
    const info = register(setup);
    setup.driver.atspi!.listWindows = async () => [];
    (setup.driver.apps as any).findByExecutable = async () => info;
    const warnings: string[] = [];
    setup.driver.log.warn = (message: unknown) => void warnings.push(String(message));
    await setup.driver.linuxLaunchApp('sleep');
    assert.equal(setup.driver.getApplication(), info);
    assert.match(warnings.join(), /Cannot bring the application to the front/);
  });
});

describe('linux: activateApp', () => {
  it('needs an application under test when it is not told which app', async () => {
    await assert.rejects(async () => await createSession().driver.linuxActivateApp(), /no application under test/);
  });

  it('switches to a running app and activates it', async () => {
    const setup = createSession();
    const info = register(setup);
    setup.driver.atspi!.listWindows = async () => [{ref: createRef('/w'), handle: 'h', name: 'Main'} as any];
    setup.helper.windows = [buildCompositorWindow('{1}', 'Main', {minimized: false})];
    assert.deepEqual(await setup.driver.linuxActivateApp(undefined, PID), {windows: ['h']});
    assert.equal(setup.driver.getApplication(), info);
    assert.equal(setup.helper.windows[0].active, true);
    // The application under test is activated without naming it
    setup.helper.windows[0].active = false;
    await setup.driver.linuxActivateApp();
    assert.equal(setup.helper.windows[0].active, true);
  });

  it('starts an app that is not running', async () => {
    const setup = createSession();
    try {
      await setup.driver.linuxActivateApp('sleep');
      assert.equal(setup.launches.length, 1);
    } finally {
      await setup.driver.apps?.shutdown(true);
    }
  });

  it('fails when the session cannot activate windows', async () => {
    const setup = createSession();
    register(setup);
    setup.driver.atspi!.listWindows = async () => [{ref: createRef('/w'), handle: 'h', name: 'Main'} as any];
    setup.helper.protocol = 8;
    await setup.driver.linuxLaunchApp(undefined, PID);
    await assert.rejects(async () => await setup.driver.linuxActivateApp(), errors.UnsupportedOperationError);
  });
});

describe('linux: queryAppState', () => {
  it('tells that an app is not running', async () => {
    const {driver} = createSession();
    assert.deepEqual(await driver.linuxQueryAppState(undefined, PID), {state: 1, windows: []});
  });

  it('tells whether a running app has an active window, and lists its windows', async () => {
    const setup = createSession();
    register(setup);
    const windows = [{ref: createRef('/w'), handle: 'h', name: 'Main', active: false, minimized: false}] as any[];
    setup.driver.atspi!.listWindows = async () => windows;
    // The compositor is not asked here: the helper has no window of this process
    assert.deepEqual(await setup.driver.linuxQueryAppState(undefined, PID), {
      state: 3,
      windows: [{handle: 'h', name: 'Main', active: false, minimized: false}],
    });
    windows[0].active = true;
    assert.equal((await setup.driver.linuxQueryAppState(undefined, PID)).state, 4);
  });

  it('adds what the compositor knows of the windows', async () => {
    const setup = createSession();
    register(setup);
    setup.driver.atspi!.listWindows = async () =>
      [
        {ref: createRef('/a'), handle: 'a', name: 'Main', active: false, minimized: false},
        {ref: createRef('/b'), handle: 'b', name: 'Settings', active: false, minimized: false},
        {ref: createRef('/c'), handle: 'c', name: 'Twin', active: false, minimized: false},
        {ref: createRef('/d'), handle: 'd', name: 'Twin', active: false, minimized: false},
      ] as any[];
    setup.helper.windows = [
      buildCompositorWindow('{1}', 'Main', {active: true, maximized: true}),
      buildCompositorWindow('{2}', 'Settings', {minimized: true}),
      buildCompositorWindow('{3}', 'Twin'),
      buildCompositorWindow('{4}', 'Twin'),
    ];
    const {state, windows} = await setup.driver.linuxQueryAppState(undefined, PID);
    // The compositor knows the focus even when the toolkit does not
    assert.equal(state, 4);
    assert.deepEqual(windows[0], {
      handle: 'a',
      name: 'Main',
      active: true,
      minimized: false,
      maximized: true,
      fullscreen: false,
    });
    assert.deepEqual([windows[1].minimized, windows[1].maximized], [true, false]);
    // Windows with one title cannot be told apart, so they keep what the toolkit says
    assert.deepEqual(windows[2], {handle: 'c', name: 'Twin', active: false, minimized: false});
  });

  it('names the monitor that shows most of each window', async () => {
    const setup = createSession();
    register(setup);
    setup.driver.atspi!.listWindows = async () =>
      ['Main', 'Settings', 'Lost'].map((name) => ({
        ref: createRef(`/${name}`),
        handle: name,
        name,
        active: false,
        minimized: false,
      })) as any[];
    const buildDisplay = (id: string, x: number): DisplayInfo => ({
      id,
      name: id,
      rect: {x, y: 0, width: 2000, height: 1000},
      pixelWidth: 2000,
      pixelHeight: 1000,
      scale: 1,
      primary: x === 0,
    });
    setup.helper.displays = [buildDisplay('DP-1', 0), buildDisplay('DP-2', 2000)];
    const buildPlacedWindow = (title: string, x: number) =>
      buildCompositorWindow(title, title, {frame: {x, y: 100, width: 800, height: 600}});
    setup.helper.windows = [
      buildPlacedWindow('Main', 100),
      buildPlacedWindow('Settings', 1800),
      buildPlacedWindow('Lost', 9000),
    ];
    const {windows} = await setup.driver.linuxQueryAppState(undefined, PID);
    // Settings is 200 px on DP-1 and 600 px on DP-2; Lost is on none
    assert.deepEqual(
      windows.map((w) => w.displayId),
      ['DP-1', 'DP-2', undefined],
    );
  });

  it('does without the compositor', async () => {
    const setup = createSession();
    register(setup);
    setup.driver.atspi!.listWindows = async () =>
      [{ref: createRef('/a'), handle: 'a', name: 'Main', active: false, minimized: true}] as any[];
    setup.helper.protocol = 2;
    assert.deepEqual((await setup.driver.linuxQueryAppState(undefined, PID)).windows, [
      {handle: 'a', name: 'Main', active: false, minimized: true},
    ]);
  });

  it('asks about the application under test, which is not running once it has exited', async () => {
    const setup = createSession();
    setup.driver.setApplication(register(setup));
    setup.driver.atspi!.listWindows = async () => [];
    assert.equal((await setup.driver.linuxQueryAppState()).state, 3);
    setup.driver.isAppRunning = () => false;
    assert.deepEqual(await setup.driver.linuxQueryAppState(), {state: 1, windows: []});
  });

  it('needs an application under test when it is not told which app', async () => {
    await assert.rejects(async () => await createSession().driver.linuxQueryAppState(), /no application under test/);
  });

  it('takes an executable that does not exist for an app that does not run, as a test may wait for it to be installed', async () => {
    assert.deepEqual(await createSession().driver.linuxQueryAppState('/no/such/app'), {state: 1, windows: []});
  });
});

describe('linux: terminateApp', {skip: !LINUX}, () => {
  it('terminates the application under test, which leaves none', async () => {
    const setup = createSession();
    const {driver} = setup;
    try {
      await driver.linuxLaunchApp('sleep', undefined, ['30']);
      const pid = driver.getApplication()?.pid as number;
      driver.isAppRunning = (app) => app.pid !== null && existsPid(app.pid);
      driver.atspi!.listWindows = async () => [{handle: 'h'}] as any[];
      assert.deepEqual(await driver.linuxTerminateApp(), {terminated: true, windows: ['h']});
      assert.equal(existsPid(pid), false);
      assert.equal(driver.getApplication(), null);
      assert.throws(() => driver.requireApp(), /no application under test/);
      // The registry drops an app whose process has gone
      setup.registered.length = 0;
      assert.equal((await driver.linuxQueryAppState(undefined, pid)).state, 1);
    } finally {
      await driver.apps?.shutdown(true);
    }
  });

  it('terminates an app by its process, and says if it was not running', async () => {
    const setup = createSession();
    try {
      await setup.driver.linuxLaunchApp('sleep', undefined, ['30']);
      const first = setup.driver.getApplication()?.pid as number;
      setup.registered.length = 0;
      assert.deepEqual(await setup.driver.linuxTerminateApp(undefined, first), {terminated: false, windows: []});
    } finally {
      await setup.driver.apps?.shutdown(true);
    }
  });

  it('does nothing without an application under test', async () => {
    await assert.rejects(async () => await createSession().driver.linuxTerminateApp(), /no application under test/);
  });

  it('forgets an application under test that has exited', async () => {
    const setup = createSession();
    setup.driver.setApplication(register(setup, 2 ** 22 + 1));
    setup.driver.isAppRunning = () => false;
    assert.deepEqual(await setup.driver.linuxTerminateApp(), {terminated: false, windows: []});
    assert.equal(setup.driver.getApplication(), null);
  });
});

describe('an app whose pid another process took', {skip: !LINUX}, () => {
  it('is not running', () => {
    const app = {ref: createRef('/root'), name: 'app', pid: process.pid};
    assert.equal(isApplicationRunning({...app, startTime: getProcessStartTime(process.pid)}), true);
    assert.equal(isApplicationRunning({...app, startTime: '1'}), false);
    assert.equal(isApplicationRunning(app), true);
  });
});

describe('ending a session', {skip: !LINUX}, () => {
  it('terminates the apps that the driver launched, unless told to keep them', async () => {
    for (const kill of [true, false]) {
      const setup = createSession();
      await setup.driver.linuxLaunchApp('sleep', undefined, ['30']);
      const pid = setup.driver.getApplication()?.pid as number;
      await setup.driver.apps?.shutdown(kill);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(existsPid(pid), !kill, `kill = ${kill}`);
      if (!kill) {
        process.kill(pid, 'SIGKILL');
      }
    }
  });
});

describe('creating a session', () => {
  it('reports an app that cannot be started as a session that was not created', async () => {
    const setup = createSession();
    const connect = AtspiSession.connect;
    AtspiSession.connect = async () => {
      setup.driver.atspi!.enableAccessibility = async () => {};
      return setup.driver.atspi!;
    };
    try {
      await assert.rejects(
        async () =>
          await new LinuxDriver({} as any).createSession({
            alwaysMatch: {platformName: 'linux', 'appium:automationName': 'Linux', 'appium:appPath': '/no/such/app'},
            firstMatch: [{}],
          } as any),
        errors.SessionNotCreatedError,
      );
    } finally {
      AtspiSession.connect = connect;
    }
  });
});

describe('naming an app', () => {
  it('does not wait for a process that is not running when activating it', async () => {
    const started = Date.now();
    await assert.rejects(
      async () => await createSession().driver.linuxActivateApp(undefined, PID),
      /No application with the process 4242 is on the AT-SPI bus/,
    );
    assert.ok(Date.now() - started < 1000);
  });

  it('lists the applications without what the driver keeps for itself', async () => {
    const {driver} = createSession();
    driver.atspi!.listApplications = async () => [{ref: createRef('/root'), name: 'app', pid: PID, startTime: '99'}];
    assert.deepEqual(await driver.linuxListApplications(), [{ref: createRef('/root'), name: 'app', pid: PID}]);
  });
});

describe('activating an app', () => {
  it('fails if the compositor does not give the window the focus', async () => {
    const setup = createSession();
    setup.driver.setApplication(register(setup));
    setup.driver.atspi!.listWindows = async () => [{ref: createRef('/w'), handle: 'h', name: 'Main'} as any];
    setup.helper.windows = [buildCompositorWindow('{1}', 'Main', {minimized: true})];
    setup.helper.refusesActivation = true;
    await assert.rejects(
      async () => await setup.driver.linuxActivateApp(),
      /did not give the window the keyboard focus/,
    );
  });

  it('keeps the application under test and its elements when the other app cannot be activated', async () => {
    const setup = createSession();
    const current = register(setup);
    const other = register(setup, PID + 1);
    setup.driver.setApplication(current);
    const id = setup.driver.elements.register(createRef('/button'));
    setup.driver.atspi!.listWindows = async () => [{ref: createRef('/w'), handle: 'h', name: 'Main'} as any];
    // The compositor has no window of the other app
    setup.helper.windows = [];
    await assert.rejects(
      async () => await setup.driver.linuxActivateApp(undefined, PID + 1),
      errors.UnsupportedOperationError,
    );
    assert.equal(setup.driver.getApplication(), current);
    assert.deepEqual(setup.driver.elements.resolve(id), createRef('/button'));
    assert.notEqual(other, current);
  });

  it('keeps the elements when the app is already the application under test', async () => {
    const setup = createSession();
    setup.driver.setApplication(register(setup));
    const id = setup.driver.elements.register(createRef('/button'));
    setup.driver.atspi!.listWindows = async () => [{ref: createRef('/w'), handle: 'h', name: 'Main'} as any];
    setup.helper.windows = [buildCompositorWindow('{1}', 'Main')];
    await setup.driver.linuxActivateApp(undefined, PID);
    assert.deepEqual(setup.driver.elements.resolve(id), createRef('/button'));
  });
});

describe('windows of a helper that is older', () => {
  it('reports a boolean for `active` even if the compositor does not say', async () => {
    const setup = createSession();
    register(setup);
    setup.driver.atspi!.listWindows = async () =>
      [{ref: createRef('/a'), handle: 'a', name: 'Main', active: false, minimized: false}] as any[];
    const old = buildCompositorWindow('{1}', 'Main') as any;
    delete old.active;
    setup.helper.windows = [old];
    assert.equal((await setup.driver.linuxQueryAppState(undefined, PID)).windows[0].active, false);
  });
});

describe('terminating with a target', {skip: !LINUX}, () => {
  it('does not terminate an app that is only a child of the named process', async () => {
    const setup = createSession();
    try {
      await setup.driver.linuxLaunchApp('sleep', undefined, ['30']);
      const pid = setup.driver.getApplication()?.pid as number;
      // The app descends from Appium and the shell that started it, but is not them, even though the driver launched it
      await assert.rejects(
        async () => await setup.driver.linuxTerminateApp(undefined, process.pid),
        errors.InvalidArgumentError,
      );
      assert.equal(existsPid(pid), true);
      assert.deepEqual((await setup.driver.linuxTerminateApp(undefined, pid)).terminated, true);
    } finally {
      await setup.driver.apps?.shutdown(true);
    }
  });

  it('does not terminate an application under test that was found through an ancestor, unless it is named', async () => {
    const child = spawn('sleep', ['30'], {stdio: 'ignore'});
    const pid = child.pid as number;
    try {
      const setup = createSession();
      setup.registered.push({ref: createRef('/root'), name: 'app', pid, startTime: null});
      // The session was told to attach to the parent of the app, which the app descends from
      setup.driver.atspi!.waitForApplication = async () => setup.registered[0];
      await setup.driver.linuxLaunchApp(undefined, process.pid);
      await assert.rejects(async () => await setup.driver.linuxTerminateApp(), errors.InvalidArgumentError);
      assert.equal(existsPid(pid), true);
      assert.equal(setup.driver.getApplication()?.pid, pid);
      assert.equal((await setup.driver.linuxTerminateApp(undefined, pid)).terminated, true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('terminates an app that left the process group of its launcher', async () => {
    const setup = createSession();
    const dir = mkdtempSync(path.join(tmpdir(), 'launcher-'));
    const file = path.join(dir, 'pid');
    try {
      await setup.driver.linuxLaunchApp('sh', undefined, ['-c', 'setsid sleep 30 & echo $! > "$0"; sleep 30', file]);
      await waitFor(() => existsSync(file) && readFileSync(file, 'utf8').trim() !== '');
      const app = Number(readFileSync(file, 'utf8'));
      const info = {ref: createRef('/app'), name: 'app', pid: app, startTime: getProcessStartTime(app)};
      setup.registered.push(info);
      setup.driver.setApplication(info);
      assert.equal((await setup.driver.linuxTerminateApp()).terminated, true);
      await waitFor(() => !existsPid(app));
      assert.equal(existsPid(app), false);
    } finally {
      await setup.driver.apps?.shutdown(true);
      rmSync(dir, {recursive: true});
    }
  });

  it('does not terminate an application that was activated through an ancestor, unless it is named', async () => {
    const child = spawn('sleep', ['30'], {stdio: 'ignore'});
    const pid = child.pid as number;
    try {
      const setup = createSession();
      setup.registered.push({ref: createRef('/root'), name: 'app', pid, startTime: getProcessStartTime(pid)});
      setup.driver.atspi!.listWindows = async () => [{ref: createRef('/w'), handle: 'h', name: 'Main'} as any];
      setup.helper.windows = [buildCompositorWindow('{1}', 'Main', {pid})];
      await setup.driver.linuxActivateApp(undefined, process.pid);
      assert.equal(setup.driver.getApplication()?.pid, pid);
      await assert.rejects(async () => await setup.driver.linuxTerminateApp(), errors.InvalidArgumentError);
      // Naming it by its path says what is meant
      (setup.driver.apps as any).findByExecutable = async () => setup.registered[0];
      await setup.driver.linuxActivateApp('sleep');
      assert.equal((await setup.driver.linuxTerminateApp('sleep')).terminated, true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('does not clear the application under test when it cannot be signalled', async () => {
    const setup = createSession();
    const info = {ref: createRef('/root'), name: 'app', pid: null};
    setup.driver.setApplication(info);
    setup.driver.apps!.find = async () => info;
    await assert.rejects(async () => await setup.driver.linuxTerminateApp(), errors.UnsupportedOperationError);
    assert.equal(setup.driver.getApplication(), info);
  });
});

describe('apps that leave their launcher', {skip: !LINUX}, () => {
  it('terminates what a launcher left behind, at the end of the session and by linux: terminateApp', async () => {
    for (const how of ['shutdown', 'terminateApp'] as const) {
      const setup = createSession();
      const dir = mkdtempSync(path.join(tmpdir(), 'launcher-'));
      const file = path.join(dir, 'pid');
      try {
        // The shell starts the app in its group and exits, as a wrapper script does
        await setup.driver.linuxLaunchApp('sh', undefined, ['-c', 'sleep 30 & echo $! > "$0"', file]);
        await waitFor(() => existsSync(file) && readFileSync(file, 'utf8').trim() !== '');
        const straggler = Number(readFileSync(file, 'utf8'));
        await waitFor(() => !existsPid(setup.launches[0]) || !isProcessAlive(setup.launches[0]));
        assert.equal(existsPid(straggler), true, 'the app is still there');
        // The registry lists the app that the launcher started
        setup.registered.length = 0;
        const info = {ref: createRef('/app'), name: 'app', pid: straggler, startTime: null};
        setup.registered.push(info);
        setup.driver.setApplication(info);
        if (how === 'shutdown') {
          await setup.driver.apps?.shutdown(true);
        } else {
          assert.equal((await setup.driver.linuxTerminateApp()).terminated, true);
        }
        await waitFor(() => !existsPid(straggler));
        assert.equal(existsPid(straggler), false, `${how} left the app running`);
      } finally {
        await setup.driver.apps?.shutdown(true);
        rmSync(dir, {recursive: true});
      }
    }
  });

  it('terminates, at the end of the session, an app that left a launcher that has exited', async () => {
    const setup = createSession();
    const dir = mkdtempSync(path.join(tmpdir(), 'launcher-'));
    const file = path.join(dir, 'pid');
    let straggler = 0;
    setup.driver.atspi!.waitForApplication = async () => {
      await waitFor(() => existsSync(file) && readFileSync(file, 'utf8').trim() !== '');
      straggler = Number(readFileSync(file, 'utf8'));
      const info = {ref: createRef('/app'), name: 'app', pid: straggler, startTime: getProcessStartTime(straggler)};
      setup.registered.push(info);
      return info;
    };
    try {
      await setup.driver.linuxLaunchApp('sh', undefined, ['-c', 'setsid sleep 30 & echo $! > "$0"', file]);
      // The launcher has exited and its group is empty, but the app lives
      await waitFor(() => !isProcessGroupAlive((setup.driver.apps as any).launched.keys().next().value as number));
      assert.equal(existsPid(straggler), true);
      await setup.driver.apps?.shutdown(true);
      await waitFor(() => !existsPid(straggler));
      assert.equal(existsPid(straggler), false);
    } finally {
      rmSync(dir, {recursive: true});
    }
  });

  it('terminates what a launch that failed has left, also outside the group', async () => {
    const setup = createSession();
    const dir = mkdtempSync(path.join(tmpdir(), 'launcher-'));
    const file = path.join(dir, 'pid');
    let straggler = 0;
    setup.driver.atspi!.waitForApplication = async () => {
      await waitFor(() => existsSync(file) && readFileSync(file, 'utf8').trim() !== '');
      straggler = Number(readFileSync(file, 'utf8'));
      return {ref: createRef('/app'), name: 'app', pid: straggler, startTime: getProcessStartTime(straggler)};
    };
    setup.driver.atspi!.waitForStableTree = async () => {
      throw new Error('the tree never settled');
    };
    try {
      await assert.rejects(
        async () =>
          await setup.driver.linuxLaunchApp('sh', undefined, [
            '-c',
            'setsid sleep 30 & echo $! > "$0"; sleep 30',
            file,
          ]),
        /never settled/,
      );
      await waitFor(() => !existsPid(straggler));
      assert.equal(existsPid(straggler), false);
    } finally {
      rmSync(dir, {recursive: true});
    }
  });

  it('terminates an app that does not show up on the bus', async () => {
    const setup = createSession();
    let started = 0;
    setup.driver.atspi!.waitForApplication = async (pid) => {
      started = pid;
      throw new Error('did not appear');
    };
    await assert.rejects(async () => await setup.driver.linuxLaunchApp('sleep', undefined, ['30']), /did not appear/);
    await waitFor(() => !existsPid(started));
    assert.equal(existsPid(started), false);
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function existsPid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
