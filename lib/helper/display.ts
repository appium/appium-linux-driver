import {errors} from 'appium/driver.js';

import {HelperRequestError} from './client.js';
import {ERROR_INTERNAL} from './protocol.js';
import {convertToDriverError} from './request.js';
import type {HelperRequester} from './request.js';

/** A monitor of the session, in the coordinate space of the compositor */
export interface DisplayInfo {
  /** The name of the connector, such as `DP-1`; `output-<n>` if the compositor gives none */
  id: string;
  /** What the compositor says about the monitor; the id if it says nothing */
  name: string;
  /** The position of the top-left corner in logical pixels, which pointer, window and screenshot coordinates use */
  x: number;
  y: number;
  /** The size in logical pixels */
  width: number;
  height: number;
  /** The size of the current mode in pixels, turned like the monitor */
  pixelWidth: number;
  pixelHeight: number;
  /** Pixels per logical pixel, such as 1.25 */
  scale: number;
  /** Whether this is the main monitor; exactly one is. If the compositor does not say, the first by position is */
  primary: boolean;
}

/** The monitors of the session through the native helper. The helper's errors are reported as W3C driver errors */
export class HelperDisplays {
  constructor(private readonly helper: HelperRequester) {}

  /**
   * @returns The monitors, ordered by position
   * @throws {errors.UnsupportedOperationError} If the session has no Wayland display to ask
   * @throws {errors.UnknownError} If the compositor failed to describe its monitors
   */
  async list(): Promise<DisplayInfo[]> {
    try {
      const result = await this.helper.request<{displays?: unknown}>('display.list', {});
      if (!Array.isArray(result?.displays)) {
        throw new errors.UnknownError('The native helper returned no displays');
      }
      return result.displays as DisplayInfo[];
    } catch (e) {
      if (e instanceof HelperRequestError && e.code === ERROR_INTERNAL) {
        throw new errors.UnknownError(e.message);
      }
      throw convertToDriverError(e);
    }
  }
}
