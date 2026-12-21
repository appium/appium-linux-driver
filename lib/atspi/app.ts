import {spawn} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';

import {ConditionUnmetError, waitForCondition} from 'asyncbox';

import {getProcessStartTime, isProcessAlive, isSameOrDescendant, listProcessGroup} from '../utils/index.js';
import {
  ATSPI,
  REGISTRY_ROOT,
  callObject,
  createRef,
  getBusPid,
  getRefBus,
  isNullRef,
  unwrapVariant,
} from './transport.js';
import type {AtspiTransport, ObjectRef} from './transport.js';
import {countNodes, walkTree} from './walker.js';

/** An application registered on the AT-SPI bus */
export interface AppInfo {
  ref: ObjectRef;
  name: string;
  pid: number | null;
  /** What `getProcessStartTime` said when the app was listed; tells the app from a later process with its pid */
  startTime?: string | null;
}

/**
 * Environment that makes toolkits expose their accessibility tree. Chromium/Electron additionally need
 * `--force-renderer-accessibility` on their command line, which only the caller can add.
 */
export const ACCESSIBILITY_ENV: Readonly<Record<string, string>> = {
  GTK_A11Y: 'atspi',
  QT_ACCESSIBILITY: '1',
  QT_LINUX_ACCESSIBILITY_ALWAYS_ON: '1',
  ACCESSIBILITY_ENABLED: '1',
};

/** How to start an app */
export interface LaunchOptions {
  command: string;
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
}

/**
 * Spawns the app with the toolkit accessibility environment, as the leader of its own process group so that
 * processes forked by a launcher script are terminated with it. The caller owns the process.
 */
export function launchApp({command, args = [], env = {}}: LaunchOptions): ChildProcess {
  return spawn(command, [...args], {
    env: {...process.env, ...ACCESSIBILITY_ENV, ...env},
    stdio: 'ignore',
    detached: true,
  });
}

/** Terminates a launched app and its process group, escalating to SIGKILL if it ignores SIGTERM */
export async function terminateApp(proc: ChildProcess, graceMs = 3000): Promise<void> {
  const pid = proc.pid;
  if (pid === undefined) {
    return;
  }
  const signalGroup = (signal: NodeJS.Signals): boolean => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      return false; // the whole group is gone
    }
  };
  const exited = new Promise<void>((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
    } else {
      proc.once('exit', () => resolve());
    }
  });
  if (!signalGroup('SIGTERM')) {
    return;
  }
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, graceMs)))]);
  clearTimeout(timer);
  // The leader may exit first and leave members behind: give them the rest of the time, then do not leave stragglers
  // The members are looked up once; the others that start meanwhile are reached by the signal at the end
  const members = listProcessGroup(pid) ?? [];
  const waitMs = graceMs - (performance.now() - started);
  await waitForCondition(() => !members.some(isProcessAlive), {waitMs, intervalMs: 50}).catch(() => {});
  signalGroup('SIGKILL');
}

/** Applications that are registered with the AT-SPI registry */
export async function listApplications(a11y: AtspiTransport): Promise<AppInfo[]> {
  const children = await callObject<string[][]>(a11y, REGISTRY_ROOT, `${ATSPI}.Accessible`, 'GetChildren');
  const apps = await Promise.all(
    children
      .map(([bus, path]) => createRef(bus, path))
      .filter((ref) => !isNullRef(ref))
      .map(async (ref): Promise<AppInfo | null> => {
        try {
          const [name, pid] = await Promise.all([
            callObject<unknown>(a11y, ref, 'org.freedesktop.DBus.Properties', 'Get', 'ss', [
              `${ATSPI}.Accessible`,
              'Name',
            ]).then((v) => String(unwrapVariant(v) ?? '')),
            getBusPid(a11y, getRefBus(ref)).catch(() => null),
          ]);
          return {ref, name, pid, startTime: pid === null ? null : getProcessStartTime(pid)};
        } catch {
          return null; // the app disappeared while being listed
        }
      }),
  );
  return apps.filter((a): a is AppInfo => a !== null);
}

/** Whether the process of the application still exists, and is the one that was listed; true if the process is not known */
export function isApplicationRunning(app: AppInfo): boolean {
  if (app.pid === null) {
    return true;
  }
  // A process that has the pid of the app now, but started later, is another one
  if (!isProcessAlive(app.pid)) {
    return false;
  }
  const now = getProcessStartTime(app.pid);
  return !app.startTime || now === null || now === app.startTime;
}

/** @returns The first registered application that `matches`, or null; all are tried at once */
export async function findApplication(
  a11y: AtspiTransport,
  matches: (app: AppInfo) => Promise<boolean>,
): Promise<AppInfo | null> {
  const apps = await listApplications(a11y);
  const results = await Promise.all(apps.map(matches));
  return apps[results.indexOf(true)] ?? null;
}

/** Waits until an application owned by `pid` (or one of its child processes) shows up on the AT-SPI bus */
export async function waitForApplication(a11y: AtspiTransport, pid: number, timeoutMs: number): Promise<AppInfo> {
  let found = null as AppInfo | null;
  try {
    await waitForCondition(
      async () => {
        found = await findApplication(
          a11y,
          async (app) => app.pid !== null && (await isSameOrDescendant(app.pid, pid)),
        );
        return found !== null;
      },
      {waitMs: timeoutMs, intervalMs: 300},
    );
  } catch (e) {
    if (!/Condition unmet/i.test((e as Error).message)) {
      throw e; // a D-Bus failure, not a missing app
    }
    throw new Error(
      `The application with process id ${pid} did not appear on the AT-SPI bus within ${timeoutMs}ms. ` +
        `It might have crashed, or it does not expose accessibility (Qt needs QT_ACCESSIBILITY=1, ` +
        `Electron needs --force-renderer-accessibility).`,
      {cause: e},
    );
  }
  return found as AppInfo;
}

/**
 * Freshly launched apps publish their tree in stages, so a first read can be nearly empty.
 * Waits until the node count stops changing; returns the final count.
 */
export async function waitForStableTree(
  a11y: AtspiTransport,
  ref: ObjectRef,
  timeoutMs: number,
  intervalMs = 400,
): Promise<number> {
  let stableRounds = 0;
  let count = 0;
  // A tree that does not settle in time is fine
  await waitForCondition(
    async () => {
      const previous = count;
      count = countNodes(await walkTree(a11y, ref));
      stableRounds = count === previous && count > 1 ? stableRounds + 1 : 0;
      return stableRounds >= 2;
    },
    {waitMs: timeoutMs, intervalMs},
  ).catch((e) => {
    if (!ConditionUnmetError.is(e)) {
      throw e;
    }
  });
  return count;
}
