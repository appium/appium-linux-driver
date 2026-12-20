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

/** How a JPEG screenshot is encoded */
export interface JpegOptions {
  /** The JPEG quality, 1 to 100 */
  quality: number;
  /** The size of the picture in percent of the size of the area, 1 to 100 */
  scale: number;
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
    const result = await this.capture({...target});
    if (typeof result?.png !== 'string' || !result.png) {
      throw new errors.UnableToCaptureScreen('The native helper returned no image');
    }
    return result.png;
  }

  /**
   * Takes a screenshot as JPEG, which is smaller and quicker to make than a PNG; this is for the frames of a stream.
   *
   * @param target - What to take, as for `screenshot`
   * @param options - The quality and the size of the picture
   * @returns The picture as JPEG
   * @throws {errors.UnsupportedOperationError} If the session has no way to take screenshots
   * @throws {errors.InvalidArgumentError} If the area has no size, or the quality or the scale is out of range
   * @throws {errors.NoSuchWindowError} If the window is gone
   * @throws {errors.UnableToCaptureScreen} If the compositor failed, e.g. the area is outside the screen
   */
  async screenshotJpeg(target: ScreenshotTarget, options: JpegOptions): Promise<Buffer> {
    const result = await this.capture({...target, format: 'jpeg', quality: options.quality, scale: options.scale});
    if (typeof result?.jpeg !== 'string' || !result.jpeg) {
      throw new errors.UnableToCaptureScreen('The native helper returned no image');
    }
    return Buffer.from(result.jpeg, 'base64');
  }

  private async capture(params: Record<string, unknown>): Promise<{png?: unknown; jpeg?: unknown}> {
    try {
      return await this.helper.request<{png?: unknown; jpeg?: unknown}>('capture.screenshot', params);
    } catch (e) {
      if (e instanceof HelperRequestError && e.code === ERROR_INTERNAL) {
        throw new errors.UnableToCaptureScreen(e.message);
      }
      throw convertToDriverError(e);
    }
  }
}
