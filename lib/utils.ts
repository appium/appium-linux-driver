import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

import {node, util} from 'appium/support.js';

/** Parent process id of a process, read from /proc; null if it cannot be determined */
export async function getParentPid(pid: number): Promise<number | null> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    // The command name is in parentheses and may contain spaces and parentheses itself
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ppid = Number.parseInt(rest[1], 10);
    return Number.isFinite(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

/** Whether `pid` is `ancestor` itself or one of its descendants (launchers and Electron fork helper processes) */
export async function isSameOrDescendant(pid: number, ancestor: number): Promise<boolean> {
  let current: number | null = pid;
  for (let depth = 0; current && current > 1 && depth < 32; depth++) {
    if (current === ancestor) {
      return true;
    }
    current = await getParentPid(current);
  }
  return false;
}

const MODULE_NAME = 'appium-linux-driver';

/**
 * Root directory of this package, found by its name so that a nested package.json does not confuse it.
 * The lookup runs once per process.
 *
 * @returns The full path to the module root
 * @throws {Error} If the root folder cannot be determined
 */
export const getModuleRoot = util.memoize(function getModuleRoot(): string {
  const root = node.getModuleRootSync(MODULE_NAME, fileURLToPath(import.meta.url));
  if (!root) {
    throw new Error(`Cannot find the root folder of the ${MODULE_NAME} Node.js module`);
  }
  return root;
});
