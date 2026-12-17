import fs from 'node:fs/promises';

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
