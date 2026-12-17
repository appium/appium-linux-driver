import {spawn} from 'node:child_process';
import type {ChildProcessWithoutNullStreams} from 'node:child_process';
import {accessSync, chmodSync, constants, existsSync} from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import type {AppiumLogger} from '@appium/types';

import {getModuleRoot} from '../utils/index.js';
import type {HelperInfo, HelperRequest, HelperResponse} from './protocol.js';

/** File name of the helper executable */
export const HELPER_BINARY = 'appium-linux-helper';
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Where the prebuilt helper of a platform lives inside this package.
 *
 * @param platform - Node.js platform name, the running one by default
 * @param arch - Node.js CPU architecture, the running one by default
 * @returns The path, e.g. `<module root>/prebuilds/linux-x64/appium-linux-helper`; the file may not exist
 */
export function getPrebuiltHelperPath(platform: string = process.platform, arch: string = process.arch): string {
  return path.join(getModuleRoot(), 'prebuilds', `${platform}-${arch}`, HELPER_BINARY);
}

/**
 * Looks the helper up: explicit path, `APPIUM_LINUX_HELPER`, the cargo build of this checkout (the install
 * script makes one when the prebuilt binary does not run), then the prebuilt binary of this platform.
 *
 * @param explicit - A path given by the user, e.g. through `appium:helperPath`
 * @returns The first existing candidate, or null if the helper is not installed
 */
export function resolveHelperPath(explicit?: string): string | null {
  const candidates = [
    explicit,
    process.env.APPIUM_LINUX_HELPER,
    path.join(getModuleRoot(), 'native', 'target', 'release', HELPER_BINARY),
    path.join(getModuleRoot(), 'native', 'target', 'debug', HELPER_BINARY),
    getPrebuiltHelperPath(),
  ];
  const found = candidates.find((c): c is string => !!c && existsSync(c));
  if (found) {
    ensureExecutable(found);
  }
  return found ?? null;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

/** A running helper process. Requests are matched to responses by id */
export class HelperClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;

  private constructor(
    private readonly proc: ChildProcessWithoutNullStreams,
    private readonly log: AppiumLogger,
  ) {
    readline.createInterface({input: proc.stdout}).on('line', (line) => this.onLine(line));
    readline.createInterface({input: proc.stderr}).on('line', (line) => this.log.debug(`[helper] ${line}`));
    proc.once('exit', (code, signal) => {
      this.closed = true;
      this.failAll(new Error(`The helper exited unexpectedly (code ${code}, signal ${signal})`));
    });
  }

  /**
   * Spawns the helper.
   *
   * @param executable - Path of the helper binary
   * @param log - Logger that receives the helper's stderr
   * @param args - Extra command line arguments
   */
  static start(executable: string, log: AppiumLogger, args: readonly string[] = []): HelperClient {
    return new HelperClient(spawn(executable, [...args], {stdio: ['pipe', 'pipe', 'pipe']}), log);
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
      throw new Error('The helper is not running');
    }
    const id = this.nextId++;
    const message: HelperRequest = {id, method, params};
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The helper did not answer '${method}' within ${REQUEST_TIMEOUT_MS}ms`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {resolve: resolve as (v: unknown) => void, reject, timer});
      this.proc.stdin.write(`${JSON.stringify(message)}\n`);
    });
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
    const exited = new Promise<void>((resolve) => this.proc.once('exit', () => resolve()));
    this.proc.stdin.end();
    const timer = setTimeout(() => this.proc.kill('SIGKILL'), 2000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }

  private onLine(line: string): void {
    let msg: HelperResponse;
    try {
      msg = JSON.parse(line) as HelperResponse;
    } catch {
      this.log.warn(`Ignoring a non-JSON line from the helper: ${line}`);
      return;
    }
    const pending = this.pending.get(msg.id);
    if (!pending) {
      return;
    }
    this.pending.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error) {
      pending.reject(new Error(`${msg.error.message} (helper error ${msg.error.code})`));
    } else {
      pending.resolve(msg.result);
    }
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

// Package managers and artifact stores may drop the executable bit; repair it when we are allowed to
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
