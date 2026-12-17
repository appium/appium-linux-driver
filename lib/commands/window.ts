import type {Rect as W3CRect} from '@appium/types';
import {errors} from 'appium/driver.js';

import {CoordType, getExtents, getRefKey, listWindows} from '../atspi/index.js';
import type {WindowInfo} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';

declare module '../driver.js' {
  interface LinuxDriver {
    getWindowHandle(): Promise<string>;
    getWindowHandles(): Promise<string[]>;
    setWindow(handle: string): Promise<void>;
    getWindowRect(): Promise<W3CRect>;
  }
}

/**
 * @returns The handle of the current window: the one selected with `setWindow`, else the active or first window.
 *   Until a window is selected, lookups still cover all windows, whichever one is reported here.
 * @throws {errors.NoSuchWindowError} If the application has no window
 */
export async function getWindowHandle(this: LinuxDriver): Promise<string> {
  return (await resolveCurrentWindow(this)).handle;
}

/** @returns The handles of all windows of the application; menus and other transient objects are not windows */
export async function getWindowHandles(this: LinuxDriver): Promise<string[]> {
  const {atspi, appRef} = this.requireApp();
  return (await listWindows(atspi.a11y, appRef)).map((w) => w.handle);
}

/**
 * Makes the window current: lookups and the page source are limited to it (plus its menus and popovers)
 * unless the `searchAllWindows` capability is set.
 *
 * @param handle - A handle returned by `getWindowHandles`
 * @throws {errors.NoSuchWindowError} If there is no such window
 */
export async function setWindow(this: LinuxDriver, handle: string): Promise<void> {
  const {atspi, appRef} = this.requireApp();
  const found = (await listWindows(atspi.a11y, appRef)).find((w) => w.handle === handle);
  if (!found) {
    throw new errors.NoSuchWindowError(`No window with handle '${handle}'`);
  }
  this.currentWindowRef = found.ref;
}

/**
 * The size is reliable. The position is the screen position that the toolkit reports, which is only meaningful
 * on X11: Wayland clients cannot learn where their window is, so it reads (0, 0) there.
 */
export async function getWindowRect(this: LinuxDriver): Promise<W3CRect> {
  const {atspi} = this.requireApp();
  const window = await resolveCurrentWindow(this);
  try {
    return await getExtents(atspi.a11y, window.ref, CoordType.Screen);
  } catch {
    throw new errors.NoSuchWindowError('The window no longer exists');
  }
}

async function resolveCurrentWindow(driver: LinuxDriver): Promise<WindowInfo> {
  const {atspi, appRef} = driver.requireApp();
  const windows = await listWindows(atspi.a11y, appRef);
  const selected = driver.currentWindowRef;
  const found = selected
    ? windows.find((w) => getRefKey(w.ref) === getRefKey(selected))
    : (windows.find((w) => w.active) ?? windows[0]);
  if (!found) {
    throw new errors.NoSuchWindowError(selected ? 'The current window was closed' : 'The application has no window');
  }
  return found;
}
