import {errors} from 'appium/driver.js';

import {HelperRequestError} from './client.js';
import {ERROR_INTERNAL} from './protocol.js';
import {convertToDriverError} from './request.js';
import type {HelperRequester} from './request.js';

/** What a screenshot shows: the screen if both are left out */
export interface ScreenshotTarget {
  /** A part of the screen, in logical pixels */
  area?: {x: number; y: number; width: number; height: number};
  /** A window, by its id from the compositor */
  window?: string;
}

/** Screenshots through the native helper. The helper's errors are reported as W3C driver errors */
export class HelperCapture {
  constructor(private readonly helper: HelperRequester) {}

  /**
   * @param target - The part of the screen to take (`{area}`), or the window to take (`{window}`, an id of the
   *   compositor); the whole screen if left out
   * @returns The picture as base64 of a PNG
   * @throws {errors.UnsupportedOperationError} If the session has no way to take screenshots
   * @throws {errors.InvalidArgumentError} If the area has no size
   * @throws {errors.NoSuchWindowError} If the window is gone
   * @throws {errors.UnableToCaptureScreen} If the compositor failed, e.g. the area is outside the screen
   */
  async screenshot(target: ScreenshotTarget = {}): Promise<string> {
    try {
      const result = await this.helper.request<{png?: unknown}>('capture.screenshot', {...target});
      if (typeof result?.png !== 'string' || !result.png) {
        throw new errors.UnableToCaptureScreen('The native helper returned no image');
      }
      return result.png;
    } catch (e) {
      if (e instanceof HelperRequestError && e.code === ERROR_INTERNAL) {
        throw new errors.UnableToCaptureScreen(e.message);
      }
      throw convertToDriverError(e);
    }
  }
}
