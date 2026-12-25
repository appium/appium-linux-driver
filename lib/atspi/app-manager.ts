import type {ChildProcess} from 'node:child_process';

import type {AppiumLogger} from '@appium/types';
import {errors} from 'appium/driver.js';

import {
  getProcessGroup,
  isProcessGroupAlive,
  getProcessStartTime,
  isRunningExecutable,
  isSameOrDescendant,
  readInterpreter,
  resolveExecutable,
  terminateProcess,
} from '../utils/index.js';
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
  /** The apps that were found through an ancestor that the caller named, by their own process ids */
  private readonly attachedVia = new Map<number, {via: number; startTime: string | null}>();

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
    let launchedPid: number | null = null;
    try {
      if (target.processId) {
        info = await this.atspi.waitForApplication(target.processId, request.timeoutMs);
      } else if (appPath) {
        const executable = await resolveExecutable(appPath);
        info = request.reuseRunning && executable ? await this.findByExecutable(executable) : null;
        if (info) {
          this.log.info(`'${appPath}' is running (pid ${info.pid}), using it`);
        } else {
          launchedPid = await this.launch(appPath, executable, request);
          info = await this.atspi.waitForApplication(launchedPid, request.timeoutMs);
          this.launched.get(launchedPid)?.apps.push(info);
        }
      }
      if (launchedPid !== null || target.processId) {
        const nodeCount = await this.atspi.waitForStableTree((info as AppInfo).ref, request.timeoutMs);
        this.log.info(`Attached to '${info?.name}' (pid ${info?.pid}); its accessibility tree has ${nodeCount} nodes`);
      }
    } catch (e) {
      // An app that does not show up would stay open, and pile up with every retry
      await this.discard(launchedPid);
      throw e;
    }
    this.markAttachment(info as AppInfo, target);
    return {info: info as AppInfo, launched: launchedPid !== null};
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
   * Takes note of how an app became the application under test, for `terminate`: one that was found through a process
   * that is only an ancestor of it is not terminated unless it is named.
   */
  markAttachment(info: AppInfo, target: AppTarget): void {
    if (info.pid === null) {
      return;
    }
    if (target.processId && target.processId !== info.pid) {
      this.attachedVia.set(info.pid, {via: target.processId, startTime: getProcessStartTime(info.pid)});
    } else {
      this.attachedVia.delete(info.pid);
    }
  }

  /**
   * Terminates the app and the processes that it started: its whole process group if this manager launched it, else
   * the process that owns it.
   *
   * @param target - What the caller named: with a process, the app must be that process, or one that was launched by
   *   it. Without, the app is the application under test, which must not have been found through an ancestor process
   *   that the manager did not launch
   * @returns Whether the app was running
   * @throws {errors.InvalidArgumentError} If the process that was named is not the app itself, only an ancestor of it
   * @throws {errors.UnsupportedOperationError} If the process of the app is not known, so that there is nothing to signal
   */
  async terminate(info: AppInfo | null, target?: AppTarget | null): Promise<boolean> {
    if (!info || !isApplicationRunning(info)) {
      return false;
    }
    if (info.pid === null) {
      throw new errors.UnsupportedOperationError(`The process of the application '${info.name}' is not known`);
    }
    this.pruneLaunched();
    const owner = await this.findLauncher(info);
    let named = target?.processId;
    if (!target && !owner) {
      named = this.findAttachment(info);
    }
    if (named !== undefined && named !== info.pid && named !== owner?.proc.pid) {
      throw new errors.InvalidArgumentError(
        `The process ${named} is not the application '${info.name}', whose process is ${info.pid}, but an ancestor of it. ` +
          `Name the process of the application to terminate it`,
      );
    }
    if (owner) {
      await this.terminateLaunched(owner);
    }
    // An app that left the process group of its launcher is not reached by the signal to the group
    if (isApplicationRunning(info)) {
      await terminateProcess(info.pid);
    }
    return true;
  }

  /** Forgets the apps; terminates the ones that this manager launched if `kill` is set */
  async shutdown(kill: boolean): Promise<void> {
    this.pruneLaunched();
    const apps = [...this.launched.values()];
    this.launched.clear();
    this.attachedVia.clear();
    if (!kill) {
      return;
    }
    await Promise.all(
      apps.map(async (launched) => {
        try {
          await this.terminateLaunched(launched);
        } catch (e) {
          this.log.warn(`Cannot terminate the application: ${(e as Error).message}`);
        }
      }),
    );
  }

  private async findByExecutable(executable: string): Promise<AppInfo | null> {
    const interpreter = await readInterpreter(executable);
    this.pruneLaunched();
    return await this.atspi.findApplication(async (app) => {
      if (app.pid === null) {
        return false;
      }
      if (await isRunningExecutable(app.pid, executable, interpreter)) {
        return true;
      }
      // A launcher that was started with this executable owns the app, which may be a child of it
      return (await this.findLauncher(app))?.executable === executable;
    });
  }

  /** The app that this manager launched, and that owns the process: it leads its group, or the process is below it */
  private async findLauncher(info: AppInfo): Promise<LaunchedApp | null> {
    if (info.pid === null) {
      return null;
    }
    const group = getProcessGroup(info.pid);
    for (const [pid, launcher] of this.launched) {
      if (group === pid || (await isSameOrDescendant(info.pid, pid))) {
        return launcher;
      }
    }
    return null;
  }

  /** The process that the caller named when the app became the application under test, if that was only an ancestor of it */
  private findAttachment(info: AppInfo): number | undefined {
    const attachment = info.pid === null ? undefined : this.attachedVia.get(info.pid);
    // A process that has the pid of the app now is not the app
    return attachment && info.pid !== null && getProcessStartTime(info.pid) === attachment.startTime
      ? attachment.via
      : undefined;
  }

  /** Terminates the group of the launched app, and the apps that it started and that are not in the group */
  private async terminateLaunched(launched: LaunchedApp): Promise<void> {
    if (!this.isLeaderTaken(launched)) {
      await terminateApp(launched.proc);
    }
    for (const app of launched.apps) {
      if (app.pid !== null && isApplicationRunning(app)) {
        await terminateProcess(app.pid);
      }
    }
  }

  /** Whether another process has the pid of the leader since it exited, so that its group is not the launched one */
  private isLeaderTaken(launched: LaunchedApp): boolean {
    const now = getProcessStartTime(launched.proc.pid as number);
    return now !== null && launched.startTime !== null && now !== launched.startTime;
  }

  /**
   * Forgets the launched apps whose processes are all gone; the leader exiting alone does not end an app, and neither
   * does the exit of the group of an app that has left it.
   */
  private pruneLaunched(): void {
    for (const [pid, launched] of this.launched) {
      const gone = this.isLeaderTaken(launched) || !isProcessGroupAlive(pid);
      if (gone && !launched.apps.some(isApplicationRunning)) {
        this.launched.delete(pid);
      }
    }
  }

  private async discard(pid: number | null): Promise<void> {
    const launched = pid === null ? undefined : this.launched.get(pid);
    if (pid !== null && launched) {
      this.launched.delete(pid);
      await this.terminateLaunched(launched).catch((e: Error) =>
        this.log.warn(`Cannot terminate the application: ${e.message}`),
      );
    }
  }

  private async launch(appPath: string, executable: string | null, request: OpenRequest): Promise<number> {
    this.log.info(`Launching '${appPath}'`);
    const proc = launchApp({command: appPath, args: request.arguments ?? [], env: request.environment ?? {}});
    await new Promise<void>((resolve, reject) => {
      proc.once('spawn', resolve);
      proc.once('error', (e) => reject(new Error(`Cannot start '${appPath}': ${e.message}`, {cause: e})));
    });
    const pid = proc.pid as number;
    this.launched.set(pid, {proc, executable, startTime: getProcessStartTime(pid), apps: []});
    return pid;
  }
}

/** An app that the manager started, whose process group it terminates */
interface LaunchedApp {
  proc: ChildProcess;
  executable: string | null;
  /** Tells the leader from a process that has its pid later, once it has exited */
  startTime: string | null;
  /** What was found on the bus for it, which may have left the group */
  apps: AppInfo[];
}
