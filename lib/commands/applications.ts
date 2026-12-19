import {errors} from 'appium/driver.js';

import {readAppTarget, readLaunchOptions} from '../atspi/index.js';
import type {AppInfo, AppTarget} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';
import type {DisplayInfo} from '../helper/index.js';
import {withDebuggingPort} from './webview-launch.js';
import {findDisplayOf, matchWindow} from './window-match.js';

/** The state of an application, with the numbers of XCUIApplicationState, which the Mac2 driver reports too (its results are shaped differently) */
export const AppState = {
  NotRunning: 1,
  RunningInBackground: 3,
  RunningInForeground: 4,
} as const;

/** A window of an application, as `linux: queryAppState` reports it */
export interface AppWindow {
  /** The handle that `getWindowHandles` and `switchToWindow` use, once the app is the application under test */
  handle: string;
  /** The title */
  name: string;
  /** Whether it is the active window, as the toolkit or the compositor reports it */
  active: boolean;
  /** Whether it is minimized; the compositor's answer where there is one, else the toolkit's */
  minimized: boolean;
  /** Whether it is maximized; only where the compositor tells, see the window commands */
  maximized?: boolean;
  /** Whether it is full screen; only where the compositor tells */
  fullscreen?: boolean;
  /** The `id` of the monitor that shows most of it, as `linux: listDisplays` has it; only where the compositor tells */
  displayId?: string;
}

/** The result of `linux: queryAppState` */
export interface AppStateResult {
  state: (typeof AppState)[keyof typeof AppState];
  /** The windows of the app; none if it is not running */
  windows: AppWindow[];
}

declare module '../driver.js' {
  interface LinuxDriver {
    linuxListApplications(): Promise<AppInfo[]>;
    linuxLaunchApp(
      appPath?: string,
      processId?: number,
      args?: string[],
      environment?: Record<string, string>,
    ): Promise<{windows: string[]}>;
    linuxActivateApp(appPath?: string, processId?: number): Promise<{windows: string[]}>;
    linuxTerminateApp(appPath?: string, processId?: number): Promise<{terminated: boolean; windows: string[]}>;
    linuxQueryAppState(appPath?: string, processId?: number): Promise<AppStateResult>;
  }
}

/** `linux: listApplications`: all applications registered on the AT-SPI bus (useful to debug attaching) */
export async function linuxListApplications(this: LinuxDriver): Promise<AppInfo[]> {
  // The start time of the process is for the driver
  return (await this.listApplications()).map(({ref, name, pid}) => ({ref, name, pid}));
}

/**
 * `linux: launchApp`: starts the app and makes it the application under test; if it is running, activates it instead.
 *
 * @param appPath - The executable to start: an absolute path, or a name resolved through `PATH`
 * @param processId - A running process (or the parent of one) to attach to, instead of `appPath`
 * @param args - Command line arguments; ignored for an app that is running
 * @param environment - Extra environment variables; ignored for an app that is running
 * @returns The handles of the windows of the app
 * @throws {errors.InvalidArgumentError} If neither `appPath` nor `processId` is given, or both
 */
export async function linuxLaunchApp(
  this: LinuxDriver,
  appPath?: string,
  processId?: number,
  args?: string[],
  environment?: Record<string, string>,
): Promise<{windows: string[]}> {
  const target = readAppTarget({appPath, processId});
  if (!target) {
    throw new errors.InvalidArgumentError(`Either 'appPath' or 'processId' must be provided`);
  }
  const options = readLaunchOptions({arguments: args, environment});
  if (this.webviewDevtoolsPort && target.appPath) {
    options.arguments = withDebuggingPort(options.arguments, this.webviewDevtoolsPort, this.log);
  }
  const {info, launched} = await this.openApplication({...target, ...options, reuseRunning: true});
  if (!launched) {
    await this.activateApplicationWindow(info).catch((e: Error) =>
      this.log.warn(`Cannot bring the application to the front: ${e.message}`),
    );
  }
  return {windows: await readHandles(this, info)};
}

/**
 * `linux: activateApp`: makes the app the application under test and brings its window to the front; starts the app
 * if it is not running.
 *
 * @param appPath - The executable of the app. Without it and `processId`, the application under test
 * @param processId - A running process of the app
 * @returns The handles of the windows of the app
 * @throws {errors.UnsupportedOperationError} If the session cannot activate windows
 */
export async function linuxActivateApp(
  this: LinuxDriver,
  appPath?: string,
  processId?: number,
): Promise<{windows: string[]}> {
  const target = readAppTarget({appPath, processId});
  let info: AppInfo | null;
  if (target) {
    info = await this.requireApps().find(target);
    if (!info) {
      if (target.processId) {
        throw new errors.InvalidArgumentError(
          `No application with the process ${target.processId} is on the AT-SPI bus: it is not running, or it does not expose accessibility`,
        );
      }
      return await linuxLaunchApp.call(this, target.appPath);
    }
  } else {
    this.requireApp();
    info = this.getApplication();
  }
  // The application under test changes only if the app could be activated
  await this.activateApplicationWindow(info as AppInfo);
  if (target) {
    this.requireApps().markAttachment(info as AppInfo, target);
  }
  this.setApplication(info);
  return {windows: await readHandles(this, info as AppInfo)};
}

/**
 * `linux: terminateApp`: terminates the app, which ends the application under test if it is that one.
 *
 * @param appPath - The executable of the app. Without it and `processId`, the application under test
 * @param processId - A running process of the app
 * @returns Whether the app was running, and the handles of the windows that it had, which are closed with it
 */
export async function linuxTerminateApp(
  this: LinuxDriver,
  appPath?: string,
  processId?: number,
): Promise<{terminated: boolean; windows: string[]}> {
  const target = readAppTarget({appPath, processId});
  const info = await resolveApp(this, target);
  // The windows have to be read before the app is gone
  const windows = info ? await readHandles(this, info) : [];
  const terminated = await this.requireApps().terminate(info, target);
  if (!target || (info?.pid != null && this.getApplication()?.pid === info.pid)) {
    this.setApplication(null);
  }
  return {terminated, windows: terminated ? windows : []};
}

/**
 * `linux: queryAppState`: tells whether the app runs and has the focus, and lists its windows.
 *
 * @param appPath - The executable of the app. Without it and `processId`, the application under test
 * @param processId - A running process of the app
 * @returns The state: `1` if it is not running, `3` if it runs and none of its windows is active, `4` if one is; and
 *   its windows with their states
 */
export async function linuxQueryAppState(
  this: LinuxDriver,
  appPath?: string,
  processId?: number,
): Promise<AppStateResult> {
  const info = await resolveApp(this, readAppTarget({appPath, processId}), true);
  if (!info) {
    return {state: AppState.NotRunning, windows: []};
  }
  const windows = await readWindows(this, info);
  return {
    state: windows.some((w) => w.active) ? AppState.RunningInForeground : AppState.RunningInBackground,
    windows,
  };
}

/**
 * @param target - The app to find; null for the application under test
 * @param ignoreMissing - Whether an `appPath` that is no executable means that the app is not running, not an error
 * @returns The running app; null if it is not running, which includes an application under test that has exited
 * @throws {errors.UnknownError} If there is no target and no application under test
 */
async function resolveApp(
  driver: LinuxDriver,
  target: AppTarget | null,
  ignoreMissing = false,
): Promise<AppInfo | null> {
  if (target) {
    try {
      return await driver.requireApps().find(target);
    } catch (e) {
      // An executable that is not there is an app that does not run, for a test that waits for it to be installed
      if (ignoreMissing && e instanceof errors.InvalidArgumentError) {
        return null;
      }
      throw e;
    }
  }
  const current = driver.getApplication();
  if (!current) {
    driver.requireApp(); // fails with the error that tells that there is no application under test
  }
  return current && driver.isAppRunning(current) ? current : null;
}

/** The handles of the windows of the app; none if they cannot be read, as when the app is going away */
async function readHandles(driver: LinuxDriver, info: AppInfo): Promise<string[]> {
  try {
    return (await driver.requireSession().listWindows(info.ref)).map((w) => w.handle);
  } catch (e) {
    driver.log.debug(`Cannot list the windows of the application: ${(e as Error).message}`);
    return [];
  }
}

/** The windows of the app, with what the compositor knows of them added where it tells and the windows can be told apart */
async function readWindows(driver: LinuxDriver, info: AppInfo): Promise<AppWindow[]> {
  const windows: AppWindow[] = (await driver.requireSession().listWindows(info.ref)).map((w) => ({
    handle: w.handle,
    name: w.name,
    active: w.active,
    minimized: w.minimized,
  }));
  if (info.pid === null || windows.length === 0) {
    return windows;
  }
  try {
    const compositor = await driver.helper.listWindows(info.pid);
    const displays = await driver.helper.listDisplays().catch((e: Error): DisplayInfo[] => {
      driver.log.debug(`The compositor does not tell the monitors: ${e.message}`);
      return [];
    });
    for (const window of windows) {
      const match = matchWindow(compositor, window.name, null);
      if ('window' in match && match.window.title === window.name) {
        window.active = window.active || match.window.active === true;
        window.minimized = match.window.minimized;
        window.maximized = match.window.maximized;
        window.fullscreen = match.window.fullscreen;
        const display = findDisplayOf(match.window.frame, displays);
        if (display) {
          window.displayId = display.id;
        }
      }
    }
  } catch (e) {
    driver.log.debug(`The compositor does not tell the state of the windows: ${(e as Error).message}`);
  }
  return windows;
}
