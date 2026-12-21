import {constants, readFileSync, readdirSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import {waitForCondition} from 'asyncbox';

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

/**
 * Whether the process exists and is not a zombie. A process that cannot be looked into, as when `/proc` hides it,
 * counts as alive if it can be signalled.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') {
      return false;
    }
  }
  return readStatSync(pid)?.state !== 'Z';
}

/** @returns A value that tells the process from a later one with the same id; null if it cannot be read */
export function getProcessStartTime(pid: number): string | null {
  return readStatSync(pid)?.startTime ?? null;
}

/** @returns The process group of the process; null if it cannot be read */
export function getProcessGroup(pid: number): number | null {
  return readStatSync(pid)?.group ?? null;
}

/** Whether a process of the group runs, which is so for a while after its leader has exited; zombies do not count */
export function isProcessGroupAlive(group: number): boolean {
  try {
    process.kill(-group, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
  // A leader that runs is the usual case, and needs no look at the other processes
  const leader = readStatSync(group);
  if (leader?.group === group && leader.state !== 'Z') {
    return true;
  }
  // Signals reach zombies too, and a process that nobody reaps (an init that does not) stays one
  const members = listProcessGroup(group);
  return members === null || members.length > 0;
}

/**
 * @returns The processes of the group that are not zombies, which takes a look at every process; null if there is no
 *   /proc to look into
 */
export function listProcessGroup(group: number): number[] | null {
  try {
    return readdirSync('/proc')
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .filter((pid) => {
        const stat = readStatSync(pid);
        return stat !== null && stat.group === group && stat.state !== 'Z';
      });
  } catch {
    return null;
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
 * Reads the interpreter of a script from its `#!` line, which `isRunningExecutable` needs to look for the script.
 *
 * @param executable - A real path, as `resolveExecutable` returns it
 * @returns For a script, the real path of the interpreter that its `#!` line names (`env` is looked through); null if the
 *   file is no script, or its interpreter is not there
 */
export async function readInterpreter(executable: string): Promise<string | null> {
  let head: string;
  try {
    const handle = await fs.open(executable, 'r');
    try {
      const {bytesRead, buffer} = await handle.read(Buffer.alloc(256), 0, 256, 0);
      head = buffer.subarray(0, bytesRead).toString('latin1');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
  if (!head.startsWith('#!')) {
    return null;
  }
  const words = head.slice(2).split('\n')[0].trim().split(/\s+/);
  if (path.basename(words[0]) === 'env') {
    // `env [-options] [NAME=value] program`
    const program = words.slice(1).find((word) => !word.startsWith('-') && !word.includes('='));
    return program ? await resolveExecutable(program) : null;
  }
  return await resolveExecutable(words[0]);
}

/**
 * Whether the process runs the executable: it is the program itself, or, for a script, the process of its interpreter
 * that has the script as its first argument that is no option (`python3 -u app.py`).
 *
 * @param executable - A real path, as `resolveExecutable` returns it
 * @param interpreter - What `readInterpreter` returned for the same executable, read by the caller once for all the
 *   processes that it asks about; null to look for the program only
 */
export async function isRunningExecutable(
  pid: number,
  executable: string,
  interpreter: string | null,
): Promise<boolean> {
  const running = await readLink(`/proc/${pid}/exe`);
  if (running === executable) {
    return true;
  }
  if (!interpreter || running !== interpreter) {
    return false;
  }
  try {
    const [, ...args] = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
    const script = args.find((arg) => arg && !arg.startsWith('-'));
    const cwd = await readLink(`/proc/${pid}/cwd`);
    // A relative path counts from where the process is, not from here
    return Boolean(script && cwd) && (await fs.realpath(path.resolve(cwd as string, script as string))) === executable;
  } catch {
    return false; // the process is gone, or belongs to another user
  }
}

/** Sends SIGTERM to the process, then SIGKILL if it is still there after `graceMs`; returns once it is gone */
export async function terminateProcess(pid: number, graceMs = 3000): Promise<void> {
  const started = getProcessStartTime(pid);
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(pid, name);
    } catch {
      // already gone
    }
  };
  signal('SIGTERM');
  // Rejects if the process outlives the grace period, which is handled below
  await waitForCondition(() => !isProcessAlive(pid), {waitMs: graceMs, intervalMs: 50}).catch(() => {});
  // The pid may be another process by now, if the first one ended and its id was taken
  if (isProcessAlive(pid) && getProcessStartTime(pid) === started) {
    signal('SIGKILL');
  }
}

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

/**
 * @returns Where a link of /proc, such as `exe` or `cwd`, points, as a real path; without the ` (deleted)` that /proc
 *   adds to a file that is gone. Null if it cannot be read
 */
async function readLink(file: string): Promise<string | null> {
  try {
    const target = (await fs.readlink(file)).replace(/ \(deleted\)$/, '');
    return await fs.realpath(target).catch(() => target);
  } catch {
    return null;
  }
}
