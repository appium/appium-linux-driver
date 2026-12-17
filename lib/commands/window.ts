import type {Rect as W3CRect} from '@appium/types';
import {errors} from 'appium/driver.js';

import {CoordType, getRefKey} from '../atspi/index.js';
import type {WindowInfo} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';
import type {CompositorWindow, WindowChange} from '../helper/index.js';

declare module '../driver.js' {
  interface LinuxDriver {
    getWindowHandle(): Promise<string>;
    getWindowHandles(): Promise<string[]>;
    setWindow(handle: string): Promise<void>;
    getWindowRect(): Promise<W3CRect>;
    setWindowRect(x: number | null, y: number | null, width: number | null, height: number | null): Promise<W3CRect>;
    maximizeWindow(): Promise<W3CRect>;
    minimizeWindow(): Promise<W3CRect>;
    fullScreenWindow(): Promise<W3CRect>;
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
  return (await atspi.listWindows(appRef)).map((w) => w.handle);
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
  const found = (await atspi.listWindows(appRef)).find((w) => w.handle === handle);
  if (!found) {
    throw new errors.NoSuchWindowError(`No window with handle '${handle}'`);
  }
  this.currentWindowRef = found.ref;
}

/**
 * The window with its decorations, where the compositor tells: KDE (KWin) does, with the position on the screen.
 * Elsewhere the size is what the toolkit reports, and the position is only meaningful on X11: Wayland clients cannot
 * learn where their window is, so it reads (0, 0) there.
 */
export async function getWindowRect(this: LinuxDriver): Promise<W3CRect> {
  const window = await resolveCurrentWindow(this);
  // Reading worked without the compositor before, so whatever goes wrong with it falls back to the toolkit
  const located = await locateWindow(this, window).catch((e: Error) => {
    if (!(e instanceof errors.UnsupportedOperationError)) {
      this.log.warn(`Cannot read the window from the compositor: ${e.message}`);
    }
    return null;
  });
  if (located) {
    return buildRect(located);
  }
  const {atspi} = this.requireApp();
  try {
    return await atspi.getExtents(window.ref, CoordType.Screen);
  } catch {
    throw new errors.NoSuchWindowError('The window no longer exists');
  }
}

/**
 * Moves and resizes the current window, after it is brought out of the maximized, full screen or minimized state.
 * A size that the application refuses, such as one below its minimum, is not applied, so the result is what the
 * window has afterwards. Needs a compositor that lets clients move windows: KDE (KWin).
 *
 * @param x - The new left edge; null keeps it
 * @param y - The new top edge; null keeps it
 * @param width - The new width; null keeps it
 * @param height - The new height; null keeps it
 * @returns The rect of the window after the change
 * @throws {errors.UnsupportedOperationError} If the session cannot move windows
 * @throws {errors.InvalidArgumentError} If a value is not a whole number, or a size is below 1
 */
export async function setWindowRect(
  this: LinuxDriver,
  x: number | null,
  y: number | null,
  width: number | null,
  height: number | null,
): Promise<W3CRect> {
  const given = {x, y, width, height};
  for (const [name, value] of Object.entries(given)) {
    if (value != null && !Number.isInteger(value)) {
      throw new errors.InvalidArgumentError(`'${name}' must be a whole number`);
    }
  }
  for (const [name, value] of [
    ['width', width],
    ['height', height],
  ] as const) {
    if (value != null && value < 1) {
      throw new errors.InvalidArgumentError(`'${name}' must be at least 1`);
    }
  }
  const change: WindowChange = {maximized: false, fullscreen: false, minimized: false};
  for (const [name, value] of Object.entries(given)) {
    if (value != null) {
      change[name as 'x' | 'y' | 'width' | 'height'] = value;
    }
  }
  return await changeWindow(this, change);
}

/**
 * Maximizes the current window, after it is brought out of the full screen or minimized state.
 *
 * @throws {errors.UnsupportedOperationError} If the session cannot change windows
 */
export async function maximizeWindow(this: LinuxDriver): Promise<W3CRect> {
  return await changeWindow(this, {maximized: true, fullscreen: false, minimized: false});
}

/**
 * Minimizes the current window.
 *
 * @throws {errors.UnsupportedOperationError} If the session cannot change windows
 */
export async function minimizeWindow(this: LinuxDriver): Promise<W3CRect> {
  return await changeWindow(this, {minimized: true});
}

/**
 * Makes the current window fill the screen, after it is brought out of the minimized state.
 *
 * @throws {errors.UnsupportedOperationError} If the session cannot change windows
 */
export async function fullScreenWindow(this: LinuxDriver): Promise<W3CRect> {
  return await changeWindow(this, {fullscreen: true, minimized: false});
}

async function changeWindow(driver: LinuxDriver, change: WindowChange): Promise<W3CRect> {
  const located = await locateWindow(driver, await resolveCurrentWindow(driver));
  return buildRect(await driver.helper.updateWindow(located.id, change));
}

/**
 * @returns The window of the compositor that the AT-SPI window stands for
 * @throws {errors.UnsupportedOperationError} If the session has no window channel, or the window cannot be told
 *   from the others of the application
 */
async function locateWindow(driver: LinuxDriver, window: WindowInfo): Promise<CompositorWindow> {
  const {atspi, appPid} = driver.requireApp();
  if (appPid === null) {
    throw new errors.UnsupportedOperationError('The process of the application is not known');
  }
  const windows = await driver.helper.listWindows(appPid);
  let match = matchWindow(windows, window.name, null);
  if ('problem' in match && match.ambiguous) {
    // The size of the window is only worth a round trip when the title does not tell
    const size = await atspi
      .getExtents(window.ref, CoordType.Screen)
      .then(({width, height}) => ({width, height}))
      .catch(() => null);
    match = matchWindow(windows, window.name, size);
  }
  if ('problem' in match) {
    throw new errors.UnsupportedOperationError(match.problem);
  }
  return match.window;
}

/** The result of `matchWindow`: the window, or why none could be told */
export type WindowMatch = {window: CompositorWindow} | {problem: string; ambiguous: boolean};

/**
 * Finds the window of the compositor that an AT-SPI window stands for: they share the process and the title, and
 * the size tells apart windows with one title.
 *
 * @param windows - The windows of the application's process
 * @param name - The name of the AT-SPI window, which is its title
 * @param size - The size that AT-SPI reports for it, which is the size of the content area; null if unknown
 */
export function matchWindow(
  windows: CompositorWindow[],
  name: string,
  size: {width: number; height: number} | null,
): WindowMatch {
  const own = windows.filter((w) => !w.popup);
  const named = own.filter((w) => w.title === name);
  if (named.length === 1) {
    return {window: named[0]};
  }
  if (named.length === 0) {
    return own.length === 1
      ? {window: own[0]}
      : {
          problem: `The compositor has no window titled '${name}' among the ${own.length} of the application`,
          ambiguous: false,
        };
  }
  const sized = size ? named.filter((w) => w.client.width === size.width && w.client.height === size.height) : [];
  return sized.length === 1
    ? {window: sized[0]}
    : {
        problem: `${named.length} windows of the application are titled '${name}', which does not tell them apart`,
        ambiguous: size === null,
      };
}

const buildRect = ({frame: {x, y, width, height}}: CompositorWindow): W3CRect => ({x, y, width, height});

async function resolveCurrentWindow(driver: LinuxDriver): Promise<WindowInfo> {
  const {atspi, appRef} = driver.requireApp();
  const windows = await atspi.listWindows(appRef);
  const selected = driver.currentWindowRef;
  const found = selected
    ? windows.find((w) => getRefKey(w.ref) === getRefKey(selected))
    : (windows.find((w) => w.active) ?? windows[0]);
  if (!found) {
    throw new errors.NoSuchWindowError(selected ? 'The current window was closed' : 'The application has no window');
  }
  return found;
}
