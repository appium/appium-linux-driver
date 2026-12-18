// Paths that the options of a driver script give.
import path from 'node:path';

/**
 * `appium driver run` starts a script in the install directory of the driver, so a relative path that the user typed
 * counts from the directory of their shell, which `INIT_CWD` (npm) or `PWD` tell.
 *
 * @param value - A path of an option, absolute or relative
 * @returns The absolute path
 */
export function resolveFromShell(value) {
  return path.resolve(process.env.INIT_CWD || process.env.PWD || process.cwd(), value);
}
