import type {AppiumLogger} from '@appium/types';
import {errors} from 'appium/driver.js';
import {net} from 'appium/support.js';

export const DEBUGGING_PORT_FLAG = '--remote-debugging-port';
export const CDP_HOST = '127.0.0.1';
const PORT_RANGE_START = 10_900;
const PORT_RANGE_END = 11_000;

/**
 * Picks the debugging port of the session, which the apps that the driver starts get as a command line flag.
 *
 * @param source - The capabilities; `webviewEnabled` turns the support on
 * @param attachesToRunning - Whether the session starts with an app that may already run, so the flag may not apply
 * @returns The port; null if web views are not enabled
 * @throws {errors.InvalidArgumentError} If an app that may already run is used without a `webviewDevtoolsPort`
 */
export async function pickWebviewPort(
  source: {webviewEnabled?: unknown; webviewDevtoolsPort?: unknown},
  attachesToRunning: boolean,
): Promise<number | null> {
  if (!source.webviewEnabled) {
    return null;
  }
  const port = source.webviewDevtoolsPort;
  if (port != null && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new errors.InvalidArgumentError(`'webviewDevtoolsPort' must be a port number`);
  }
  if (attachesToRunning && port == null) {
    throw new errors.InvalidArgumentError(
      `'webviewDevtoolsPort' capability must be set with 'noReset' or 'processId', since the app may already run ` +
        `without the debugging flag, and the driver cannot choose its port`,
    );
  }
  return (
    (port as number | undefined) ?? (await net.getFreePort({port: [PORT_RANGE_START, PORT_RANGE_END], host: CDP_HOST}))
  );
}

/**
 * The driver owns the debugging flag, so one that the user passed is replaced.
 *
 * @returns The arguments with `--remote-debugging-port=<port>` as the last one
 */
export function withDebuggingPort(args: readonly string[] | undefined, port: number, log: AppiumLogger): string[] {
  const userArgs = removeDebuggingPortArgs(args ?? []);
  if (userArgs.length !== (args ?? []).length) {
    log.warn(`Ignoring '${DEBUGGING_PORT_FLAG}' in the app arguments. Use 'webviewDevtoolsPort' capability instead`);
  }
  return [...userArgs, `${DEBUGGING_PORT_FLAG}=${port}`];
}

// Handles both the `--flag=value` and the `--flag value` forms
function removeDebuggingPortArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === DEBUGGING_PORT_FLAG) {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        i++;
      }
    } else if (!args[i].startsWith(`${DEBUGGING_PORT_FLAG}=`)) {
      result.push(args[i]);
    }
  }
  return result;
}
