import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access, readFile, stat} from 'node:fs/promises';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const COMMAND_TIMEOUT_MS = 5000;

/** What the session checks look at on the host; tests answer in its place */
export interface Probe {
  readonly env: NodeJS.ProcessEnv;
  /** @returns The output of the command, or null if it is not installed or fails */
  run(command: string, args: string[]): Promise<string | null>;
  /** @returns The content of the file, or null if it cannot be read */
  readText(path: string): Promise<string | null>;
  /** @returns Whether the path is a directory that the user may write to */
  isWritableDirectory(path: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
}

/** The probe of the host that Appium runs on */
export const systemProbe: Probe = {
  env: process.env,
  async run(command, args) {
    try {
      return (await exec(command, args, {timeout: COMMAND_TIMEOUT_MS})).stdout.trim();
    } catch {
      return null;
    }
  },
  async readText(path) {
    return await readFile(path, 'utf8').catch(() => null);
  },
  async isWritableDirectory(path) {
    try {
      return (await stat(path)).isDirectory() && (await access(path, constants.W_OK).then(() => true));
    } catch {
      return false;
    }
  },
  async exists(path) {
    return await access(path).then(
      () => true,
      () => false,
    );
  },
};
