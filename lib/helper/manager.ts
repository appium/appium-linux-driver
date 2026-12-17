import type {AppiumLogger} from '@appium/types';
import {errors} from 'appium/driver.js';

import {HelperClient, resolveHelperPath} from './client.js';
import {HelperInput, convertToDriverError} from './input.js';
import type {HelperRequester} from './input.js';
import {PROTOCOL_VERSION} from './protocol.js';
import type {HelperInfo} from './protocol.js';
import {HelperWindows} from './windows.js';
import type {CompositorWindow, WindowChange} from './windows.js';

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

  /**
   * Presses or releases one key of a W3C key action; see `HelperInput.pressKey`.
   *
   * @returns Whether the key changed its state
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or has no input channel
   */
  async pressKey(value: string, down: boolean): Promise<boolean> {
    return await new HelperInput(await this.acquire()).pressKey(value, down);
  }

  /**
   * Types text at the end of the focused field, see `HelperInput.appendText`.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or has no input channel
   */
  async appendText(text: string): Promise<void> {
    await new HelperInput(await this.acquire()).appendText(text);
  }

  /**
   * Selects the content of the focused field and deletes it.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or has no input channel
   */
  async clearFocused(): Promise<void> {
    await new HelperInput(await this.acquire()).clearFocused();
  }

  /**
   * @param pid - The process that owns the windows
   * @returns Its windows as the compositor sees them; see `HelperWindows.list`
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, or the session has no window channel
   */
  async listWindows(pid: number): Promise<CompositorWindow[]> {
    return await new HelperWindows(await this.acquire()).list(pid);
  }

  /**
   * Changes a window of the compositor; see `HelperWindows.update`.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, or the session has no window channel
   * @throws {errors.NoSuchWindowError} If the window is gone
   */
  async updateWindow(id: string, change: WindowChange): Promise<CompositorWindow> {
    return await new HelperWindows(await this.acquire()).update(id, change);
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

  private async acquire(): Promise<HelperProcess> {
    if (!this.current?.running) {
      const started = this.launch();
      try {
        await ensureCompatible(started);
      } catch (e) {
        await started.stop().catch(() => {});
        throw convertToDriverError(e);
      }
      this.current = started;
    }
    return this.current;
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
