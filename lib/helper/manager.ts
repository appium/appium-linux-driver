import type {AppiumLogger} from '@appium/types';
import {errors} from 'appium/driver.js';

import {HelperCapture} from './capture.js';
import type {JpegOptions, ScreenshotTarget} from './capture.js';
import {HelperClient, resolveHelperPath} from './client.js';
import {HelperClipboard} from './clipboard.js';
import {HelperDisplays} from './display.js';
import type {DisplayInfo} from './display.js';
import {HelperInput} from './input.js';
import {
  ACTIVATE_PROTOCOL,
  CAPTURE_PROTOCOL,
  CLIPBOARD_PROTOCOL,
  CLOSE_PROTOCOL,
  DISPLAY_PROTOCOL,
  INPUT_PROTOCOL,
  JPEG_PROTOCOL,
  POINTER_PROTOCOL,
  SCROLL_PROTOCOL,
  WINDOW_PROTOCOL,
} from './protocol.js';
import type {HelperInfo} from './protocol.js';
import {convertToDriverError} from './request.js';
import type {HelperRequester} from './request.js';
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
  /** The protocol that the running helper speaks */
  private protocol = 0;
  private starting: Promise<HelperProcess> | null = null;
  private startingHelper: HelperProcess | null = null;
  private generation = 0;
  private stopped = false;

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
    return await new HelperInput(await this.acquire(INPUT_PROTOCOL)).pressKey(value, down);
  }

  /**
   * Moves the pointer to a position on the screen; see `HelperInput.movePointer`.
   *
   * @throws {errors.MoveTargetOutOfBoundsError} If the position is outside the screen
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or has no input channel
   */
  async movePointer(x: number, y: number): Promise<void> {
    await new HelperInput(await this.acquire(POINTER_PROTOCOL)).movePointer(x, y);
  }

  /**
   * Scrolls the window under the pointer; see `HelperInput.scroll`.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or has no input channel
   */
  async scroll(deltaX: number, deltaY: number): Promise<void> {
    await new HelperInput(await this.acquire(SCROLL_PROTOCOL)).scroll(deltaX, deltaY);
  }

  /**
   * Presses or releases a mouse button; see `HelperInput.pressButton`.
   *
   * @returns Whether the button changed its state
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or has no input channel
   */
  async pressButton(button: number, down: boolean): Promise<boolean> {
    return await new HelperInput(await this.acquire(POINTER_PROTOCOL)).pressButton(button, down);
  }

  /**
   * Types text at the end of the focused field, see `HelperInput.appendText`.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or has no input channel
   */
  async appendText(text: string): Promise<void> {
    await new HelperInput(await this.acquire(INPUT_PROTOCOL)).appendText(text);
  }

  /**
   * Selects the content of the focused field and deletes it.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or has no input channel
   */
  async clearFocused(): Promise<void> {
    await new HelperInput(await this.acquire(INPUT_PROTOCOL)).clearFocused();
  }

  /**
   * @param pid - The process that owns the windows
   * @returns Its windows as the compositor sees them; see `HelperWindows.list`
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, or the session has no window channel
   */
  async listWindows(pid: number): Promise<CompositorWindow[]> {
    return await new HelperWindows(await this.acquire(WINDOW_PROTOCOL)).list(pid);
  }

  /**
   * Changes a window of the compositor; see `HelperWindows.update`.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed (or too old for `activate`), or the session has no window channel
   * @throws {errors.NoSuchWindowError} If the window is gone
   */
  async updateWindow(id: string, change: WindowChange): Promise<CompositorWindow> {
    const protocol = change.activate ? ACTIVATE_PROTOCOL : WINDOW_PROTOCOL;
    return await new HelperWindows(await this.acquire(protocol)).update(id, change);
  }

  /**
   * Closes a window of the compositor; see `HelperWindows.close`.
   *
   * @returns Whether the window is gone
   * @throws {errors.UnsupportedOperationError} If the helper is not installed or too old, or the session has no window channel
   * @throws {errors.NoSuchWindowError} If the window was gone already
   */
  async closeWindow(id: string): Promise<boolean> {
    return await new HelperWindows(await this.acquire(CLOSE_PROTOCOL)).close(id);
  }

  /**
   * Takes a screenshot; see `HelperCapture.screenshot`.
   *
   * @returns The picture as base64 of a PNG
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or the session has no capture channel
   * @throws {errors.NoSuchWindowError} If the window of a window screenshot is gone
   * @throws {errors.UnableToCaptureScreen} If the compositor failed to take it
   */
  async screenshot(target: ScreenshotTarget = {}): Promise<string> {
    return await new HelperCapture(await this.acquire(CAPTURE_PROTOCOL)).screenshot(target);
  }

  /**
   * Takes a screenshot as JPEG; see `HelperCapture.screenshotJpeg`.
   *
   * @returns The picture as JPEG
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old (it needs protocol 10), or the session has no capture channel
   * @throws {errors.InvalidArgumentError} If the quality or the scale is out of range
   * @throws {errors.UnableToCaptureScreen} If the compositor failed to take it
   */
  async screenshotJpeg(target: ScreenshotTarget, options: JpegOptions): Promise<Buffer> {
    return await new HelperCapture(await this.acquire(JPEG_PROTOCOL)).screenshotJpeg(target, options);
  }

  /**
   * Reads the text of the clipboard; see `HelperClipboard.getText`.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or the session has no clipboard channel
   * @throws {errors.UnknownError} If the program that owns the clipboard did not hand it over
   */
  async getClipboardText(): Promise<string> {
    return await new HelperClipboard(await this.acquire(CLIPBOARD_PROTOCOL)).getText();
  }

  /**
   * Sets the text of the clipboard; see `HelperClipboard.setText`.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or the session has no clipboard channel
   * @throws {errors.InvalidArgumentError} If the text is longer than 1 MiB or has a NUL character
   */
  async setClipboardText(text: string): Promise<void> {
    await new HelperClipboard(await this.acquire(CLIPBOARD_PROTOCOL)).setText(text);
  }

  /**
   * Lists the monitors of the session; see `HelperDisplays.list`.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed, too old, or the session has no Wayland display
   */
  async listDisplays(): Promise<DisplayInfo[]> {
    return await new HelperDisplays(await this.acquire(DISPLAY_PROTOCOL)).list();
  }

  /** Releases the keys and buttons that actions hold; does nothing if the helper is not running */
  async releaseHeldInput(): Promise<void> {
    if (this.current?.running) {
      await new HelperInput(this.current).releaseAll();
    }
  }

  /** Stops the helper after a bounded attempt to release the held keys */
  async stop(): Promise<void> {
    this.stopped = true;
    this.generation++;
    const starting = this.starting;
    const startingHelper = this.startingHelper;
    if (startingHelper) {
      await startingHelper.stop().catch(() => {});
    }
    if (starting) {
      await starting.catch(() => {});
    }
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

  /**
   * @param minProtocol - The first protocol that has what the caller needs. A helper that is older keeps running for
   *   the features that it has, and is not started again for each request that it cannot serve.
   */
  private async acquire(minProtocol: number): Promise<HelperProcess> {
    if (this.stopped) {
      throw new errors.NoSuchDriverError('Session has been terminated');
    }
    let helper = this.current;
    if (!helper?.running) {
      this.starting ??= this.runStartHelper(this.generation);
      helper = await this.starting;
    }
    if (this.stopped) {
      throw new errors.NoSuchDriverError('Session has been terminated');
    }
    if (this.protocol < minProtocol) {
      throw new errors.UnsupportedOperationError(
        `The native helper speaks protocol ${this.protocol}, this needs ${minProtocol}: update the helper`,
      );
    }
    return helper;
  }

  private async runStartHelper(launchGen: number): Promise<HelperProcess> {
    try {
      return await this.startHelper(launchGen);
    } finally {
      this.starting = null;
    }
  }

  private async startHelper(launchGen: number): Promise<HelperProcess> {
    const started = this.launch();
    this.startingHelper = started;
    let protocol: number;
    try {
      protocol = await readProtocol(started);
    } catch (e) {
      if (!this.stopped && this.generation === launchGen) {
        await started.stop().catch(() => {});
      }
      throw this.stopped || this.generation !== launchGen
        ? new errors.NoSuchDriverError('The native helper was stopped while starting')
        : convertToDriverError(e);
    } finally {
      if (this.startingHelper === started) {
        this.startingHelper = null;
      }
    }
    if (this.stopped || this.generation !== launchGen) {
      throw new errors.NoSuchDriverError('The native helper was stopped while starting');
    }
    this.protocol = protocol;
    this.current = started;
    return started;
  }
}

async function readProtocol(helper: HelperProcess): Promise<number> {
  const info = await helper.request<HelperInfo>('version');
  return typeof info?.protocol === 'number' ? info.protocol : 0;
}
