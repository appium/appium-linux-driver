import {errors} from 'appium/driver.js';

import {readAppTarget, readLaunchOptions} from '../atspi/index.js';
import type {AppInfo, AppTarget} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';

/** The state of an application, numbered like XCUIApplicationState so that tests can share code with the Mac2 driver */
export const AppState = {
  NotRunning: 1,
  RunningInBackground: 3,
  RunningInForeground: 4,
} as const;

declare module '../driver.js' {
  interface LinuxDriver {
    linuxListApplications(): Promise<AppInfo[]>;
    linuxLaunchApp(
      appPath?: string,
      processId?: number,
      args?: string[],
      environment?: Record<string, string>,
    ): Promise<null>;
    linuxActivateApp(appPath?: string, processId?: number): Promise<null>;
    linuxTerminateApp(appPath?: string, processId?: number): Promise<boolean>;
    linuxQueryAppState(appPath?: string, processId?: number): Promise<number>;
  }
}

/** `linux: listApplications`: all applications registered on the AT-SPI bus (useful to debug attaching) */
export async function linuxListApplications(this: LinuxDriver): Promise<AppInfo[]> {
  return await this.listApplications();
}

/**
 * `linux: launchApp`: starts the app and makes it the application under test; if it is running, activates it instead.
 *
 * @param appPath - The executable to start: an absolute path, or a name resolved through `PATH`
 * @param processId - A running process (or the parent of one) to attach to, instead of `appPath`
 * @param args - Command line arguments; ignored for an app that is running
 * @param environment - Extra environment variables; ignored for an app that is running
 * @throws {errors.InvalidArgumentError} If neither `appPath` nor `processId` is given, or both
 */
export async function linuxLaunchApp(
  this: LinuxDriver,
  appPath?: string,
  processId?: number,
  args?: string[],
  environment?: Record<string, string>,
): Promise<null> {
  const target = readAppTarget({appPath, processId});
  if (!target) {
    throw new errors.InvalidArgumentError(`Either 'appPath' or 'processId' must be provided`);
  }
  const {launched} = await this.openApplication({
    ...target,
    ...readLaunchOptions({arguments: args, environment}),
    reuseRunning: true,
  });
  if (!launched) {
    await this.activateCurrentWindow().catch((e: Error) =>
      this.log.warn(`Cannot bring the application to the front: ${e.message}`),
    );
  }
  return null;
}

/**
 * `linux: activateApp`: makes the app the application under test and brings its window to the front; starts the app
 * if it is not running.
 *
 * @param appPath - The executable of the app. Without it and `processId`, the application under test
 * @param processId - A running process of the app
 * @throws {errors.UnsupportedOperationError} If the session cannot activate windows
 */
export async function linuxActivateApp(this: LinuxDriver, appPath?: string, processId?: number): Promise<null> {
  const target = readAppTarget({appPath, processId});
  if (target) {
    const info = await this.requireApps().find(target);
    if (!info) {
      return await linuxLaunchApp.call(this, target.appPath, target.processId);
    }
    this.setApplication(info);
  } else {
    this.requireApp();
  }
  await this.activateCurrentWindow();
  return null;
}

/**
 * `linux: terminateApp`: terminates the app, which ends the application under test if it is that one.
 *
 * @param appPath - The executable of the app. Without it and `processId`, the application under test
 * @param processId - A running process of the app
 * @returns Whether the app was running
 */
export async function linuxTerminateApp(this: LinuxDriver, appPath?: string, processId?: number): Promise<boolean> {
  const target = readAppTarget({appPath, processId});
  const info = await resolveApp(this, target);
  const wasRunning = await this.requireApps().terminate(info);
  if (!target || (info?.pid != null && this.getApplication()?.pid === info.pid)) {
    this.setApplication(null);
  }
  return wasRunning;
}

/**
 * `linux: queryAppState`: tells whether the app runs and has the focus.
 *
 * @param appPath - The executable of the app. Without it and `processId`, the application under test
 * @param processId - A running process of the app
 * @returns `1` if it is not running, `3` if it runs and none of its windows is active, `4` if one is
 */
export async function linuxQueryAppState(this: LinuxDriver, appPath?: string, processId?: number): Promise<number> {
  const info = await resolveApp(this, readAppTarget({appPath, processId}));
  if (!info) {
    return AppState.NotRunning;
  }
  const windows = await this.requireSession().listWindows(info.ref);
  return windows.some((w) => w.active) ? AppState.RunningInForeground : AppState.RunningInBackground;
}

/**
 * @param target - The app to find; null for the application under test
 * @returns The running app; null if it is not running, which includes an application under test that has exited
 * @throws {errors.UnknownError} If there is no target and no application under test
 */
async function resolveApp(driver: LinuxDriver, target: AppTarget | null): Promise<AppInfo | null> {
  if (target) {
    return await driver.requireApps().find(target);
  }
  const current = driver.getApplication();
  if (!current) {
    driver.requireApp(); // fails with the error that tells that there is no application under test
  }
  return current && driver.isAppRunning(current) ? current : null;
}
