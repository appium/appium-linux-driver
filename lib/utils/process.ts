import {constants, readFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/** What `/proc/<pid>/stat` says about a process */
interface ProcessStat {
  state: string;
  parent: number;
  group: number;
  /** Clock ticks after the boot at which the process started; tells a process from a later one with the same id */
  startTime: string;
}

function parseStat(stat: string): ProcessStat | null {
  // The command name is in parentheses and may contain spaces and parentheses itself
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const parent = Number.parseInt(rest[1], 10);
  const group = Number.parseInt(rest[2], 10);
  return Number.isFinite(parent) && Number.isFinite(group)
    ? {state: rest[0], parent, group, startTime: rest[19]}
    : null;
}

function readStatSync(pid: number): ProcessStat | null {
  try {
    return parseStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

/** Parent process id of a process, read from /proc; null if it cannot be determined */
export async function getParentPid(pid: number): Promise<number | null> {
  try {
    return parseStat(await fs.readFile(`/proc/${pid}/stat`, 'utf8'))?.parent ?? null;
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
  const stat = readStatSync(pid);
  return stat !== null && stat.state !== 'Z';
}

/** @returns A value that tells the process from a later one with the same id; null if it cannot be read */
export function getProcessStartTime(pid: number): string | null {
  return readStatSync(pid)?.startTime ?? null;
}

/** @returns The process group of the process; null if it cannot be read */
export function getProcessGroup(pid: number): number | null {
  return readStatSync(pid)?.group ?? null;
}

/** Whether any process of the group exists, which is so for a while after its leader has exited */
export function isProcessGroupAlive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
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
 * Whether the process runs the executable: it is the program itself, or, for an executable that is a script, the
 * process of its interpreter, which has the script as its first argument (`python3 app.py`).
 *
 * @param executable - A real path, as `resolveExecutable` returns it
 * @param scripts - Whether to look for the script of an interpreter, which takes more reads than the program itself
 */
export async function isRunningExecutable(pid: number, executable: string, scripts = true): Promise<boolean> {
  try {
    if ((await fs.realpath(`/proc/${pid}/exe`)) === executable) {
      return true;
    }
    if (!scripts || !(await isScript(executable))) {
      return false;
    }
    const [, script] = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
    // A relative path counts from where the process is, not from here
    return (
      Boolean(script) && (await fs.realpath(path.resolve(await fs.readlink(`/proc/${pid}/cwd`), script))) === executable
    );
  } catch {
    return false; // the process is gone, or belongs to another user
  }
}

/** Whether the file starts with `#!`, so that it runs through an interpreter */
async function isScript(file: string): Promise<boolean> {
  const handle = await fs.open(file, 'r');
  try {
    const {bytesRead, buffer} = await handle.read(Buffer.alloc(2), 0, 2, 0);
    return bytesRead === 2 && buffer.toString() === '#!';
  } finally {
    await handle.close();
  }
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
