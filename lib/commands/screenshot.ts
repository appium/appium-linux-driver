import {errors} from 'appium/driver.js';

import {CoordType, isGoneError} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';

/** The screenshot of one display, as `linux: screenshots` returns it */
export interface DisplayScreenshot {
  /** The id of the display, as `linux: listDisplays` has it */
  id: string;
  /** Whether this is the main display */
  primary: boolean;
  /** The picture as base64 of a PNG */
  payload: string;
}

declare module '../driver.js' {
  interface LinuxDriver {
    linuxTakeScreenshots(displayId?: string): Promise<DisplayScreenshot[]>;
    getScreenshot(): Promise<string>;
    getElementScreenshot(elementId: string): Promise<string>;
    linuxTakeWindowScreenshot(): Promise<string>;
  }
}

/**
 * Takes a screenshot of the whole screen, which may hold other windows than the ones of the application.
 *
 * @returns The picture as base64 of a PNG
 * @throws {errors.UnsupportedOperationError} If the session has no way to take screenshots: KDE (KWin) and GNOME with
 *   the extension of the driver have
 */
export async function getScreenshot(this: LinuxDriver): Promise<string> {
  return await this.helper.screenshot();
}

/**
 * Takes a screenshot of the area of the screen that an element covers.
 *
 * @param elementId - The element to take
 * @returns The picture as base64 of a PNG
 * @throws {errors.StaleElementReferenceError} If the element no longer exists
 * @throws {errors.UnableToCaptureScreen} If the element has no size, or (on GNOME) is not entirely inside the screen
 * @throws {errors.UnsupportedOperationError} If the session has no way to take screenshots or to place the window
 */
export async function getElementScreenshot(this: LinuxDriver, elementId: string): Promise<string> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  const origin = await this.getElementWindowOrigin(elementId);
  const rect = await atspi.getExtents(ref, CoordType.Window).catch((e: unknown) => {
    throw isGoneError(e) ? new errors.StaleElementReferenceError('The element no longer exists') : e;
  });
  const x = Math.floor(origin.x + rect.x);
  const y = Math.floor(origin.y + rect.y);
  const width = Math.ceil(origin.x + rect.x + rect.width) - x;
  const height = Math.ceil(origin.y + rect.y + rect.height) - y;
  if (!(width > 0 && height > 0)) {
    throw new errors.UnableToCaptureScreen('The element has no size on the screen');
  }
  return await this.helper.screenshot({area: {x, y, width, height}});
}

/**
 * Takes a screenshot of the current window, with its decorations. KDE (KWin) takes the window itself, so what covers
 * it on the screen is not in the picture; on GNOME the part of the screen that the window covers is taken, so a window
 * above it shows.
 *
 * @returns The picture as base64 of a PNG
 * @throws {errors.NoSuchWindowError} If the window is gone
 * @throws {errors.UnsupportedOperationError} If the session has no way to take screenshots or to tell the window of the
 *   compositor from the others of the application
 * @throws {errors.UnableToCaptureScreen} If the compositor failed, e.g. the window is minimized
 */
export async function linuxTakeWindowScreenshot(this: LinuxDriver): Promise<string> {
  const {id} = await this.getCompositorWindow();
  return await this.helper.screenshot({window: id});
}

/**
 * Takes a screenshot of each display, or of one. The picture of a display is the area that its `rect` covers, so
 * its size follows the scale as for any area (see the screenshots guide). The displays are taken one after the other,
 * so they are not a snapshot of one moment, and one that fails fails the command.
 *
 * @param displayId - The id of a display, as `linux: listDisplays` has it; all displays if left out
 * @returns The displays ordered by position, each with its picture
 * @throws {errors.InvalidArgumentError} If no display has the id
 * @throws {errors.UnsupportedOperationError} If the session has no way to list displays or to take screenshots
 * @throws {errors.UnableToCaptureScreen} If the compositor failed to take a picture
 */
export async function linuxTakeScreenshots(this: LinuxDriver, displayId?: string): Promise<DisplayScreenshot[]> {
  if (displayId !== undefined && typeof displayId !== 'string') {
    throw new errors.InvalidArgumentError('The displayId must be a string, an id from "linux: listDisplays"');
  }
  const displays = await this.helper.listDisplays();
  const selected = displayId === undefined ? displays : displays.filter((d) => d.id === displayId);
  if (displayId !== undefined && selected.length === 0) {
    const known = displays.map((d) => `'${d.id}'`).join(', ') || 'none';
    throw new errors.InvalidArgumentError(`There is no display '${displayId}'. The displays are: ${known}`);
  }
  const shots: DisplayScreenshot[] = [];
  for (const {id, primary, rect} of selected) {
    shots.push({id, primary, payload: await this.helper.screenshot({area: rect})});
  }
  return shots;
}
