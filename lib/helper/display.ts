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
  /** The position and size in logical pixels, which pointer, window and screenshot coordinates use */
  rect: {x: number; y: number; width: number; height: number};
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

/**
 * @param helper - Lists the monitors
 * @param displayId - The id of a display, as `linux: listDisplays` has it; all displays if undefined
 * @returns The displays ordered by position, or the one with the id
 * @throws {errors.InvalidArgumentError} If the id is not a string, or no display has it
 * @throws {errors.UnsupportedOperationError} If the session has no way to list displays
 */
export async function selectDisplays(
  helper: {listDisplays(): Promise<DisplayInfo[]>},
  displayId?: string,
): Promise<DisplayInfo[]> {
  if (displayId !== undefined && typeof displayId !== 'string') {
    throw new errors.InvalidArgumentError('The displayId must be a string, an id from "linux: listDisplays"');
  }
  const displays = await helper.listDisplays();
  const selected = displayId === undefined ? displays : displays.filter((d) => d.id === displayId);
  if (displayId !== undefined && selected.length === 0) {
    const known = displays.map((d) => `'${d.id}'`).join(', ') || 'none';
    throw new errors.InvalidArgumentError(`There is no display '${displayId}'. The displays are: ${known}`);
  }
  return selected;
}

/**
 * @param helper - Lists the monitors
 * @returns The area that all displays cover, in logical pixels; null if the session cannot tell them
 */
export async function getScreenArea(helper: {
  listDisplays(): Promise<DisplayInfo[]>;
}): Promise<{x: number; y: number; width: number; height: number} | null> {
  try {
    const displays = await selectDisplays(helper);
    if (displays.length === 0) {
      return null;
    }
    const left = Math.min(...displays.map((d) => d.rect.x));
    const top = Math.min(...displays.map((d) => d.rect.y));
    const right = Math.max(...displays.map((d) => d.rect.x + d.rect.width));
    const bottom = Math.max(...displays.map((d) => d.rect.y + d.rect.height));
    return {x: left, y: top, width: right - left, height: bottom - top};
  } catch {
    return null;
  }
}
