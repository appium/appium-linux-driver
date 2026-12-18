import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access, readFile, stat} from 'node:fs/promises';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const COMMAND_TIMEOUT_MS = 5000;
const answers = new Map<string, Promise<string | null>>();

/** What the session checks look at on the host; tests answer in its place */
export interface Probe {
  /** The environment of the session */
  readonly env: NodeJS.ProcessEnv;
  /** The id of the user that runs Appium, for the commands that look at processes */
  readonly uid: string;
  /** @returns The output of the command, or null if it is not installed or fails */
  run(command: string, args: string[]): Promise<string | null>;
  /** @returns The content of the file, or null if it cannot be read */
  readText(path: string): Promise<string | null>;
  /** @returns Whether the path is a directory that the user may write to */
  isWritableDirectory(path: string): Promise<boolean>;
  /** @returns Whether the path exists */
  exists(path: string): Promise<boolean>;
}

/** The probe of the host that Appium runs on */
export const systemProbe: Probe = {
  env: process.env,
  uid: String(process.getuid?.() ?? ''),
  async run(command, args) {
    // Several checks ask the same question, and a command that hangs should cost its time once
    const key = [command, ...args].join('\0');
    let answer = answers.get(key);
    if (!answer) {
      answer = runCommand(command, args);
      answers.set(key, answer);
    }
    return await answer;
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

async function runCommand(command: string, args: string[]): Promise<string | null> {
  try {
    return (await exec(command, args, {timeout: COMMAND_TIMEOUT_MS})).stdout.trim();
  } catch {
    return null;
  }
}
