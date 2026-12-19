import {spawn} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';

import {waitForCondition} from 'asyncbox';

import {isProcessAlive, isSameOrDescendant} from '../utils/index.js';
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
  const timer = setTimeout(() => signalGroup('SIGKILL'), graceMs);
  try {
    await exited;
    // The leader may exit first and leave members behind; do not leave stragglers
    signalGroup('SIGKILL');
  } finally {
    clearTimeout(timer);
  }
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
          return {ref, name, pid};
        } catch {
          return null; // the app disappeared while being listed
        }
      }),
  );
  return apps.filter((a): a is AppInfo => a !== null);
}

/** Whether the process of the application still exists; true if the process is not known */
export function isApplicationRunning(app: AppInfo): boolean {
  return app.pid === null || isProcessAlive(app.pid);
}

/** @returns The first registered application that `matches`, or null */
export async function findApplication(
  a11y: AtspiTransport,
  matches: (app: AppInfo) => Promise<boolean>,
): Promise<AppInfo | null> {
  for (const app of await listApplications(a11y)) {
    if (await matches(app)) {
      return app;
    }
  }
  return null;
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
  const deadline = Date.now() + timeoutMs;
  let previous = -1;
  let stableRounds = 0;
  let count = 0;
  while (Date.now() < deadline) {
    count = countNodes(await walkTree(a11y, ref));
    stableRounds = count === previous && count > 1 ? stableRounds + 1 : 0;
    if (stableRounds >= 2) {
      break;
    }
    previous = count;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return count;
}
