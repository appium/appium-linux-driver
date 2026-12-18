import {errors} from 'appium/driver.js';

import {CoordType, isGoneError} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';

declare module '../driver.js' {
  interface LinuxDriver {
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
