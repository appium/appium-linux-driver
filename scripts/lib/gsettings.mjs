// The gsettings command for the driver scripts: one place for how it is run and what its failures mean.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec = promisify(execFile);

/** There is no gsettings program, which is the case on a host without GLib tools */
export class GsettingsMissingError extends Error {}

/**
 * @param args - The arguments of gsettings
 * @returns Its output without the surrounding whitespace
 * @throws {GsettingsMissingError} If gsettings is not installed
 * @throws {Error} If gsettings fails, e.g. for a schema that the host does not have (GNOME Shell is not installed)
 */
export async function gsettings(...args) {
  try {
    return (await exec('gsettings', args)).stdout.trim();
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw new GsettingsMissingError(`gsettings is not available: ${e.message}`, {cause: e});
    }
    throw new Error(`gsettings ${args.join(' ')} failed: ${e.stderr?.trim() || e.message}`, {cause: e});
  }
}
