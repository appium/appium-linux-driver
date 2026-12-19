import type {ChildProcess} from 'node:child_process';

import type {AppiumLogger} from '@appium/types';
import {errors} from 'appium/driver.js';

import {isRunningExecutable, isSameOrDescendant, resolveExecutable, terminateProcess} from '../utils/index.js';
import {isApplicationRunning, launchApp, terminateApp} from './app.js';
import type {AppInfo} from './app.js';
import type {AtspiSession} from './session.js';

/** Names an app: by the executable that runs it, or by its process; at most one of them */
export interface AppTarget {
  appPath?: string;
  processId?: number;
}

/** What to open: the target, how to start it and how long to wait for it */
export interface OpenRequest extends AppTarget {
  arguments?: string[];
  environment?: Record<string, string>;
  /** Attach to a running instance of `appPath` instead of starting another one */
  reuseRunning: boolean;
  timeoutMs: number;
}

/** The app that `AppManager.open` ended up with, and whether it was started for this request */
export interface OpenedApp {
  info: AppInfo;
  launched: boolean;
}

/** An app that the manager started, whose process group it terminates */
interface LaunchedApp {
  proc: ChildProcess;
  executable: string | null;
}

/**
 * Checks the `appium:appPath`/`appium:processId` pair, and the launch options that go with it.
 *
 * @returns The target, or null when neither is given
 * @throws {errors.InvalidArgumentError} If both are given, or a value has the wrong type
 */
export function readAppTarget(source: {appPath?: unknown; processId?: unknown}): AppTarget | null {
  const {appPath, processId} = source;
  if (appPath != null && processId != null) {
    throw new errors.InvalidArgumentError(`'appPath' and 'processId' are mutually exclusive`);
  }
  if (appPath != null) {
    if (typeof appPath !== 'string' || !appPath) {
      throw new errors.InvalidArgumentError(`'appPath' must be a non-empty string`);
    }
    return {appPath};
  }
  if (processId != null) {
    if (typeof processId !== 'number' || !Number.isInteger(processId) || processId < 1) {
      throw new errors.InvalidArgumentError(`'processId' must be a positive integer`);
    }
    return {processId};
  }
  return null;
}

/**
 * Checks the command line arguments and the environment of an app to start.
 *
 * @throws {errors.InvalidArgumentError} If the arguments are not all strings, or the environment does not map names to strings
 */
export function readLaunchOptions(source: {arguments?: unknown; environment?: unknown}): {
  arguments?: string[];
  environment?: Record<string, string>;
} {
  const args = source.arguments;
  if (args != null && (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))) {
    throw new errors.InvalidArgumentError(`'arguments' must be an array of strings`);
  }
  const env = source.environment;
  if (env != null && (typeof env !== 'object' || Object.values(env).some((v) => typeof v !== 'string'))) {
    throw new errors.InvalidArgumentError(`'environment' must map names to string values`);
  }
  return {arguments: args as string[] | undefined, environment: env as Record<string, string> | undefined};
}

/** Starts, finds and terminates the applications of a session; the one under test is held by the driver */
export class AppManager {
  private readonly launched = new Map<number, LaunchedApp>();

  constructor(
    private readonly atspi: AtspiSession,
    private readonly log: AppiumLogger,
  ) {}

  /**
   * Starts the app, or finds the running one, and waits for its accessibility tree.
   *
   * @throws {errors.InvalidArgumentError} If the target is missing or invalid
   * @throws {Error} If the app cannot be started or does not show up on the AT-SPI bus
   */
  async open(request: OpenRequest): Promise<OpenedApp> {
    const target = readAppTarget(request);
    if (!target) {
      throw new errors.InvalidArgumentError(`Either 'appPath' or 'processId' must be provided`);
    }
    const {appPath} = target;
    let info: AppInfo | null = null;
    let launched = false;
    if (target.processId) {
      info = await this.atspi.waitForApplication(target.processId, request.timeoutMs);
    } else if (appPath) {
      const executable = await resolveExecutable(appPath);
      info = request.reuseRunning && executable ? await this.findByExecutable(executable) : null;
      if (info) {
        this.log.info(`'${appPath}' is running (pid ${info.pid}), using it`);
      } else {
        const pid = await this.launch(appPath, executable, request);
        launched = true;
        info = await this.atspi.waitForApplication(pid, request.timeoutMs);
      }
    }
    if (launched || target.processId) {
      const nodeCount = await this.atspi.waitForStableTree((info as AppInfo).ref, request.timeoutMs);
      this.log.info(`Attached to '${info?.name}' (pid ${info?.pid}); its accessibility tree has ${nodeCount} nodes`);
    }
    return {info: info as AppInfo, launched};
  }

  /**
   * Finds a running app on the AT-SPI bus, without waiting.
   *
   * @returns The app; null if it is not running or does not expose accessibility
   * @throws {errors.InvalidArgumentError} If `appPath` names no executable
   */
  async find(target: AppTarget): Promise<AppInfo | null> {
    if (target.processId) {
      const pid = target.processId;
      return await this.atspi.findApplication(
        async (app) => app.pid !== null && (await isSameOrDescendant(app.pid, pid)),
      );
    }
    const executable = await resolveExecutable(target.appPath ?? '');
    if (!executable) {
      throw new errors.InvalidArgumentError(`'${target.appPath}' is not an executable file`);
    }
    return await this.findByExecutable(executable);
  }

  /**
   * Terminates the app and the processes that it started: its whole process group if this manager launched it, else
   * the process that owns it.
   *
   * @returns Whether the app was running
   */
  async terminate(info: AppInfo | null): Promise<boolean> {
    if (!info || !isApplicationRunning(info)) {
      return false;
    }
    const owner = await this.findLauncher(info);
    if (owner) {
      await terminateApp(owner.proc);
    } else if (info.pid !== null) {
      await terminateProcess(info.pid);
    }
    return true;
  }

  /** Forgets the apps; terminates the ones that this manager launched if `kill` is set */
  async shutdown(kill: boolean): Promise<void> {
    const apps = [...this.launched.values()];
    this.launched.clear();
    if (!kill) {
      return;
    }
    await Promise.all(
      apps.map(async ({proc}) => {
        try {
          await terminateApp(proc);
        } catch (e) {
          this.log.warn(`Cannot terminate the application: ${(e as Error).message}`);
        }
      }),
    );
  }

  private async findByExecutable(executable: string): Promise<AppInfo | null> {
    return await this.atspi.findApplication(async (app) => {
      if (app.pid === null) {
        return false;
      }
      if (await isRunningExecutable(app.pid, executable)) {
        return true;
      }
      // A launcher that was started with this executable owns the app, which may be a child of it
      const pid = app.pid;
      for (const [launcherPid, launcher] of this.launched) {
        if (launcher.executable === executable && (await isSameOrDescendant(pid, launcherPid))) {
          return true;
        }
      }
      return false;
    });
  }

  private async findLauncher(info: AppInfo): Promise<LaunchedApp | null> {
    for (const [pid, launcher] of this.launched) {
      if (info.pid !== null && (await isSameOrDescendant(info.pid, pid))) {
        return launcher;
      }
    }
    return null;
  }

  private async launch(appPath: string, executable: string | null, request: OpenRequest): Promise<number> {
    this.log.info(`Launching '${appPath}'`);
    const proc = launchApp({command: appPath, args: request.arguments ?? [], env: request.environment ?? {}});
    await new Promise<void>((resolve, reject) => {
      proc.once('spawn', resolve);
      proc.once('error', (e) => reject(new Error(`Cannot start '${appPath}': ${e.message}`, {cause: e})));
    });
    const pid = proc.pid as number;
    this.launched.set(pid, {proc, executable});
    proc.once('exit', () => this.launched.delete(pid));
    return pid;
  }
}
