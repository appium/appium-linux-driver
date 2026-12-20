import {spawn} from 'node:child_process';
import type {ChildProcessWithoutNullStreams} from 'node:child_process';
import {accessSync, chmodSync, constants, existsSync} from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import type {AppiumLogger} from '@appium/types';

import {getModuleRoot} from '../utils/index.js';
import type {HelperInfo, HelperNotification, HelperRequest, HelperResponse} from './protocol.js';

/** File name of the helper executable */
export const HELPER_BINARY = 'appium-linux-helper';
/** File name of the streamer executable, which streams the screen through PipeWire and is optional */
export const STREAMER_BINARY = 'appium-linux-streamer';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_LOGGED_LINE = 200;

/**
 * Where the prebuilt helper of a platform lives inside this package.
 *
 * @param platform - Node.js platform name, the running one by default
 * @param arch - Node.js CPU architecture, the running one by default
 * @returns The path, e.g. `<module root>/prebuilds/linux-x64/appium-linux-helper`; the file may not exist
 */
export function getPrebuiltHelperPath(platform: string = process.platform, arch: string = process.arch): string {
  return getPrebuiltPath(HELPER_BINARY, platform, arch);
}

/**
 * Looks the helper up: `APPIUM_LINUX_HELPER`, the release build of this package (the install script or the doctor
 * makes one when the prebuilt binary does not run), then the prebuilt binary of this platform.
 *
 * @returns The first existing candidate, or null if the helper is not installed
 */
export function resolveHelperPath(): string | null {
  return resolveExecutable(HELPER_BINARY, 'APPIUM_LINUX_HELPER');
}

/**
 * Looks the streamer up the same way: `APPIUM_LINUX_STREAMER`, the release build, the prebuilt binary.
 *
 * @returns The first existing candidate, or null if the streamer is not installed, which is no error: the driver takes
 *   screenshots instead
 */
export function resolveStreamerPath(): string | null {
  return resolveExecutable(STREAMER_BINARY, 'APPIUM_LINUX_STREAMER');
}

/** An error that the helper answered a request with; `code` is one of the `ERROR_*` codes of the protocol */
export class HelperRequestError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(`${message} (helper error ${code})`);
    this.name = 'HelperRequestError';
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

/** A running helper process. Requests are matched to responses by id; messages without an id are notifications */
export class HelperClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly notificationListeners = new Set<(notification: HelperNotification) => void>();
  private readonly exitListeners = new Set<(error: Error) => void>();
  private closed = false;
  private stopping = false;

  private constructor(
    private readonly proc: ChildProcessWithoutNullStreams,
    private readonly log: AppiumLogger,
    private readonly label: string,
  ) {
    readline.createInterface({input: proc.stdout}).on('line', (line) => this.onLine(line));
    readline.createInterface({input: proc.stderr}).on('line', (line) => this.log.debug(`[${this.label}] ${line}`));
    // A failed spawn (wrong architecture, no permission) emits 'error' and never 'exit'
    proc.once('error', (e) => {
      this.closed = true;
      this.fail(new Error(`Cannot run the ${this.label}: ${e.message}`));
    });
    proc.stdin.on('error', () => {}); // a dead helper is reported through 'exit'
    proc.once('exit', (code, signal) => {
      this.closed = true;
      this.fail(new Error(`The ${this.label} exited unexpectedly (code ${code}, signal ${signal})`));
    });
  }

  /**
   * Spawns the helper.
   *
   * @param executable - Path of the helper binary
   * @param log - Logger that receives the helper's stderr
   * @param args - Extra command line arguments
   * @param label - What the process is called in the log and the errors, such as `streamer`
   */
  static start(executable: string, log: AppiumLogger, args: readonly string[] = [], label = 'helper'): HelperClient {
    return new HelperClient(spawn(executable, [...args], {stdio: ['pipe', 'pipe', 'pipe']}), log, label);
  }

  /**
   * Listens to the notifications of the process: its messages that answer no request.
   *
   * @returns A function that removes the listener
   */
  onNotification(listener: (notification: HelperNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  /**
   * Listens to the end of the process, which it has not been told to make with `stop`.
   *
   * @returns A function that removes the listener
   */
  onExit(listener: (error: Error) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /**
   * Sends a request and waits for the matching response.
   *
   * @param method - Helper method name
   * @param params - Method parameters
   * @throws {Error} If the helper is not running, reports an error or does not answer within 30 s
   */
  async request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.closed) {
      throw new Error(`The ${this.label} is not running`);
    }
    const id = this.nextId++;
    const message: HelperRequest = {id, method, params};
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The ${this.label} did not answer '${method}' within ${REQUEST_TIMEOUT_MS}ms`));
        // A stuck helper may still press keys later and holds up every request behind it
        this.kill();
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {resolve: resolve as (v: unknown) => void, reject, timer});
      this.proc.stdin.write(`${JSON.stringify(message)}\n`);
    });
  }

  /** Whether the process is alive, so that requests can be sent */
  get running(): boolean {
    return !this.closed;
  }

  /** @returns The helper version and the protocol version it speaks */
  async info(): Promise<HelperInfo> {
    return await this.request<HelperInfo>('version');
  }

  /** Fails unless the helper answers */
  async ping(): Promise<void> {
    await this.request('ping');
  }

  /** Closes stdin so the helper exits; kills it after 2 s */
  async stop(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.stopping = true;
    const exited = new Promise<void>((resolve) => {
      this.proc.once('exit', () => resolve());
      this.proc.once('error', () => resolve());
    });
    this.proc.stdin.end();
    const timer = setTimeout(() => this.proc.kill('SIGKILL'), 2000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }

  private kill(): void {
    this.closed = true;
    this.proc.kill('SIGKILL');
    this.fail(new Error(`The ${this.label} was stopped because it did not answer in time`));
  }

  private onLine(line: string): void {
    let msg: HelperResponse & Partial<HelperNotification>;
    try {
      msg = JSON.parse(line) as HelperResponse & Partial<HelperNotification>;
    } catch {
      this.log.warn(`Ignoring a non-JSON line from the ${this.label}: ${line.slice(0, MAX_LOGGED_LINE)}`);
      return;
    }
    if (typeof msg === 'object' && msg !== null && msg.id === undefined && typeof msg.method === 'string') {
      const notification = {method: msg.method, params: msg.params};
      for (const listener of this.notificationListeners) {
        listener(notification);
      }
      return;
    }
    if (typeof msg !== 'object' || msg === null || typeof msg.id !== 'number') {
      this.log.warn(`Ignoring an unexpected message from the ${this.label}: ${line.slice(0, MAX_LOGGED_LINE)}`);
      return;
    }
    const pending = this.pending.get(msg.id);
    if (!pending) {
      return;
    }
    this.pending.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error) {
      pending.reject(new HelperRequestError(msg.error.message, msg.error.code));
    } else {
      pending.resolve(msg.result);
    }
  }

  /** The process is gone: the requests that wait fail, and those who listen to the end are told */
  private fail(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
    if (!this.stopping) {
      for (const listener of this.exitListeners) {
        listener(error);
      }
    }
  }
}

/**
 * Where the prebuilt executable of a platform lives inside this package.
 *
 * @param binary - The file name of the executable
 * @param platform - Node.js platform name, the running one by default
 * @param arch - Node.js CPU architecture, the running one by default
 */
function getPrebuiltPath(binary: string, platform: string, arch: string): string {
  return path.join(getModuleRoot(), 'prebuilds', `${platform}-${arch}`, binary);
}

/**
 * Looks an executable of this package up: the environment variable, the release build of this package, then the
 * prebuilt binary of this platform.
 *
 * @param binary - The file name of the executable
 * @param variable - The environment variable that names it
 * @returns The first existing candidate, or null if it is not installed
 */
function resolveExecutable(binary: string, variable: string): string | null {
  const candidates = [
    process.env[variable],
    path.join(getModuleRoot(), 'native', 'target', 'release', binary),
    getPrebuiltPath(binary, process.platform, process.arch),
  ];
  const found = candidates.find((c): c is string => !!c && existsSync(c));
  // Only files of this package are repaired: a user-supplied path is never ours to chmod
  if (found && found.startsWith(path.join(getModuleRoot(), path.sep))) {
    ensureExecutable(found);
  }
  return found ?? null;
}

// Package managers and artifact stores may drop the executable bit of the files they ship; repair it
function ensureExecutable(file: string): void {
  try {
    accessSync(file, constants.X_OK);
  } catch {
    try {
      chmodSync(file, 0o755);
    } catch {
      // not ours to change; spawning reports the problem
    }
  }
}
