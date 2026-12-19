import os from 'node:os';
import path from 'node:path';

/**
 * @param env - The environment of the session
 * @returns The data directories of the XDG specification, the one of the user first: `XDG_DATA_HOME`, or
 *   `~/.local/share`, and `XDG_DATA_DIRS`, or its default. A variable that is set but empty counts as unset, and a
 *   relative entry is ignored, as the specification says.
 */
export function getDataDirectories(env: NodeJS.ProcessEnv): string[] {
  const home =
    env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
      ? env.XDG_DATA_HOME
      : path.join(env.HOME || os.homedir(), '.local', 'share');
  const dirs = (env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter((d) => path.isAbsolute(d));
  return [home, ...dirs];
}
