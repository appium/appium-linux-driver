import type {AppiumLogger} from '@appium/types';
import {errors} from 'appium/driver.js';

import {HelperClient, resolveHelperPath} from './client.js';
import {HelperInput, toDriverError} from './input.js';
import type {HelperRequester} from './input.js';
import {PROTOCOL_VERSION} from './protocol.js';
import type {HelperInfo} from './protocol.js';

/** A running helper, as the manager needs it */
export interface HelperProcess extends HelperRequester {
  readonly running: boolean;
  stop(): Promise<void>;
}

/** Starts a helper process */
export type HelperLauncher = () => HelperProcess;

/** How long the release of held keys may take when the session ends */
const RELEASE_TIMEOUT_MS = 2000;

/** Starts the bundled helper (see `resolveHelperPath`) */
export function createHelperLauncher(log: () => AppiumLogger): HelperLauncher {
  return () => {
    const path = resolveHelperPath();
    if (!path) {
      throw new errors.UnsupportedOperationError(
        'The native helper is not installed, which input without AT-SPI needs. Build it with `appium driver doctor linux`',
      );
    }
    log().info(`Starting the native helper '${path}'`);
    return HelperClient.start(path, log());
  };
}

/** Owns the helper process of a session: starts it when a command needs it and again after it died */
export class HelperManager {
  private current: HelperProcess | null = null;

  constructor(
    private readonly launch: HelperLauncher,
    private readonly releaseTimeoutMs = RELEASE_TIMEOUT_MS,
  ) {}

  /** @returns Whether a helper process is alive */
  get isRunning(): boolean {
    return this.current?.running === true;
  }

  /**
   * Keyboard input through the helper.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed or too old for the driver
   */
  async getInput(): Promise<HelperInput> {
    if (!this.current?.running) {
      const started = this.launch();
      try {
        await ensureCompatible(started);
      } catch (e) {
        await started.stop().catch(() => {});
        throw toDriverError(e);
      }
      this.current = started;
    }
    return new HelperInput(this.current);
  }

  /** Releases the keys that key actions hold; does nothing if the helper is not running */
  async releaseHeldKeys(): Promise<void> {
    if (this.current?.running) {
      await new HelperInput(this.current).releaseAll();
    }
  }

  /** Stops the helper after a bounded attempt to release the held keys */
  async stop(): Promise<void> {
    const helper = this.current;
    this.current = null;
    if (!helper?.running) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        new HelperInput(helper).releaseAll(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.releaseTimeoutMs);
        }),
      ]);
    } catch {
      // Closing the helper drops its devices, which releases the keys anyway
    } finally {
      clearTimeout(timer);
    }
    await helper.stop();
  }
}

async function ensureCompatible(helper: HelperProcess): Promise<void> {
  const info = await helper.request<HelperInfo>('version');
  if (!(info?.protocol >= PROTOCOL_VERSION)) {
    throw new errors.UnsupportedOperationError(
      `The native helper speaks protocol ${info?.protocol}, the driver needs ${PROTOCOL_VERSION}: update the helper`,
    );
  }
}
