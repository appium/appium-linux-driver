import {constants, readFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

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

/** Whether the process exists and is not a zombie; a process whose state cannot be read counts as gone */
export function isProcessAlive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

/**
 * Resolves a command like the shell: a path with a slash as it is, a bare name through `PATH`.
 *
 * @returns The real path of the executable file; null if there is none
 */
export async function resolveExecutable(command: string): Promise<string | null> {
  const candidates = command.includes('/')
    ? [path.resolve(command)]
    : (process.env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir || '.', command));
  for (const candidate of candidates) {
    try {
      const real = await fs.realpath(candidate);
      if ((await fs.stat(real)).isFile()) {
        await fs.access(real, constants.X_OK);
        return real;
      }
    } catch {
      // not here, or not executable
    }
  }
  return null;
}

/**
 * Whether the process runs the executable: it is the program itself, or the script that an interpreter runs
 * (`python3 app.py` is the program `app.py`).
 *
 * @param executable - A real path, as `resolveExecutable` returns it
 */
export async function isRunningExecutable(pid: number, executable: string): Promise<boolean> {
  try {
    if ((await fs.realpath(`/proc/${pid}/exe`)) === executable) {
      return true;
    }
    const cmdline = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
    const [first, second] = cmdline.split('\0');
    for (const word of [first, second]) {
      if (word && (await resolveExecutable(word)) === executable) {
        return true;
      }
    }
  } catch {
    // the process is gone, or belongs to another user
  }
  return false;
}

/** Sends SIGTERM to the process, then SIGKILL if it is still there after `graceMs`; returns once it is gone */
export async function terminateProcess(pid: number, graceMs = 3000): Promise<void> {
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(pid, name);
    } catch {
      // already gone
    }
  };
  signal('SIGTERM');
  const deadline = Date.now() + graceMs;
  while (isProcessAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (isProcessAlive(pid)) {
    signal('SIGKILL');
  }
}
