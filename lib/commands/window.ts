import type {Rect as W3CRect} from '@appium/types';
import {errors} from 'appium/driver.js';
import {ConditionUnmetError, waitForCondition} from 'asyncbox';

import {CoordType, getRefKey, isGoneError} from '../atspi/index.js';
import type {AppInfo, AtspiSession, ObjectRef, WindowInfo} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';
import type {CompositorWindow, WindowChange} from '../helper/index.js';
import {matchWindow} from './window-match.js';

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
    closeWindow(): Promise<string[]>;
    /** @internal */
    activateApplicationWindow(info: AppInfo): Promise<void>;
    /** @internal */
    getCompositorWindow(): Promise<CompositorWindow>;
    /** @internal */
    getWindowOrigin(): Promise<{x: number; y: number}>;
    /** @internal */
    getElementWindowOrigin(elementId: string): Promise<{x: number; y: number}>;
    /** @internal */
    getElementCenterInWindow(elementId: string): Promise<{x: number; y: number}>;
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
  const info = this.getApplication();
  if (this.closedLastWindow && info && !this.isAppRunning(info)) {
    return []; // it exited as `closeWindow` asked
  }
  const {appRef} = this.requireApp();
  return (await this.listOpenWindows(appRef)).map((w) => w.handle);
}

/**
 * Makes the window current: lookups and the page source are limited to it (plus its menus and popovers)
 * unless the `searchAllWindows` capability is set.
 *
 * @param handle - A handle returned by `getWindowHandles`
 * @throws {errors.NoSuchWindowError} If there is no such window
 */
export async function setWindow(this: LinuxDriver, handle: string): Promise<void> {
  const {appRef} = this.requireApp();
  const found = (await this.listOpenWindows(appRef)).find((w) => w.handle === handle);
  if (!found) {
    throw new errors.NoSuchWindowError(`No window with handle '${handle}'`);
  }
  this.currentWindowRef = found.ref;
}

/**
 * The window with its decorations, where the compositor tells: KDE (KWin) and GNOME with the extension of the driver do, with the position on the screen.
 * Elsewhere the size is what the toolkit reports, and the position is only meaningful on X11: Wayland clients cannot
 * learn where their window is, so it reads (0, 0) there.
 *
 * @throws {errors.NoSuchWindowError} If there is no current window, or it is closed or hidden
 */
export async function getWindowRect(this: LinuxDriver): Promise<W3CRect> {
  const window = await resolveCurrentWindow(this);
  // Reading worked without the compositor before, so whatever goes wrong with it falls back to the toolkit
  const located = await locateWindow(this, window).catch((e: Error) => {
    if (e instanceof errors.NoSuchWindowError) {
      throw e;
    }
    if (!(e instanceof errors.UnsupportedOperationError)) {
      reportCompositorFailure(this, e);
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
 * window has afterwards. Needs a compositor that lets clients move windows: KDE (KWin), or GNOME with the extension of the driver.
 *
 * @param x - The new left edge; null keeps it
 * @param y - The new top edge; null keeps it
 * @param width - The new width; null keeps it
 * @param height - The new height; null keeps it
 * @returns The rect of the window after the change
 * @throws {errors.NoSuchWindowError} If there is no current window, or it is closed or hidden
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
 * @throws {errors.NoSuchWindowError} If there is no current window, or it is closed or hidden
 * @throws {errors.UnsupportedOperationError} If the session cannot change windows
 */
export async function maximizeWindow(this: LinuxDriver): Promise<W3CRect> {
  return await changeWindow(this, {maximized: true, fullscreen: false, minimized: false});
}

/**
 * Minimizes the current window.
 *
 * @throws {errors.NoSuchWindowError} If there is no current window, or it is closed or hidden
 * @throws {errors.UnsupportedOperationError} If the session cannot change windows
 */
export async function minimizeWindow(this: LinuxDriver): Promise<W3CRect> {
  return await changeWindow(this, {minimized: true});
}

/**
 * Makes the current window fill the screen, after it is brought out of the minimized state.
 *
 * @throws {errors.NoSuchWindowError} If there is no current window, or it is closed or hidden
 * @throws {errors.UnsupportedOperationError} If the session cannot change windows
 */
export async function fullScreenWindow(this: LinuxDriver): Promise<W3CRect> {
  return await changeWindow(this, {fullscreen: true, minimized: false});
}

/**
 * Closes the current window, as its close button does. The application may keep it, e.g. to ask about unsaved changes,
 * and then it is still among the handles. The window stays the current one, so switch to another before going on.
 *
 * @returns The handles of the windows that remain; empty if the application has exited
 * @throws {errors.NoSuchWindowError} If there is no current window, or it is closed or hidden
 * @throws {errors.UnsupportedOperationError} If the session cannot close windows
 */
export async function closeWindow(this: LinuxDriver): Promise<string[]> {
  const window = await resolveCurrentWindow(this);
  const located = await locateWindow(this, window);
  const key = getRefKey(window.ref);
  const {appRef} = this.requireApp();
  const info = this.getApplication();
  const closed = await this.helper.closeWindow(located.id);
  // Also if it stays for now: the next command must not move on to another window when it goes later
  this.currentWindowRef = window.ref;
  this.closeRequests.set(key, closed);
  let remaining: WindowInfo[] = [];
  try {
    // The toolkit drops a closed window from its tree some time after the compositor does
    await waitForCondition(
      async () => {
        const windows = await this.listOpenWindows(appRef);
        remaining = closed ? windows.filter((w) => getRefKey(w.ref) !== key) : windows;
        return remaining.length === windows.length;
      },
      {waitMs: CLOSED_WINDOW_TIMEOUT_MS, intervalMs: CLOSED_WINDOW_POLL_MS},
    );
  } catch (e) {
    if (isGoneError(e) || (info && !this.isAppRunning(info))) {
      remaining = [];
    } else if (!(e instanceof ConditionUnmetError)) {
      // A toolkit that keeps listing the closed window is not an error: it is left out
      throw e;
    }
  }
  this.closedLastWindow = remaining.length === 0;
  return remaining.map((w) => w.handle);
}

/**
 * @returns The window of the compositor that the current window of the application stands for
 * @throws {errors.NoSuchWindowError} If there is no current window, or it is closed or hidden
 * @throws {errors.UnsupportedOperationError} If the session has no window channel, or the window cannot be told
 *   from the others of the application
 */
export async function getCompositorWindow(this: LinuxDriver): Promise<CompositorWindow> {
  return await locateWindow(this, await resolveCurrentWindow(this));
}

/**
 * @returns The screen position of the top-left corner of the content area of the current window, which is what
 *   AT-SPI coordinates of its elements start at
 * @throws {errors.NoSuchWindowError} If there is no current window, or it is closed or hidden
 * @throws {errors.UnsupportedOperationError} If the session has no window channel, or the window cannot be told
 *   from the others of the application
 */
export async function getWindowOrigin(this: LinuxDriver): Promise<{x: number; y: number}> {
  const {client} = await locateWindow(this, await resolveCurrentWindow(this));
  return {x: client.x, y: client.y};
}

/**
 * @param elementId - An element of the application
 * @returns The screen position of the corner of the content area of the window that contains the element, which is
 *   not necessarily the current one
 * @throws {errors.NoSuchWindowError} If the window of the element is closed or hidden
 * @throws {errors.StaleElementReferenceError} If the element no longer exists
 * @throws {errors.UnsupportedOperationError} If the session has no window channel, or the element is in a menu or
 *   popup, which the compositor does not know as a window
 */
export async function getElementWindowOrigin(this: LinuxDriver, elementId: string): Promise<{x: number; y: number}> {
  const {atspi, appRef} = this.requireApp();
  return await readElement(this, elementId, async (ref) => {
    const window = await atspi.findWindowOf(appRef, ref);
    if (!window) {
      throw new errors.UnsupportedOperationError(
        'The element is in a menu or popup, which the compositor does not know as a window',
      );
    }
    const {client} = await locateWindow(this, window);
    return {x: client.x, y: client.y};
  });
}

/**
 * @param elementId - An element of the application
 * @returns The center of the element, measured from the corner of its window
 * @throws {errors.StaleElementReferenceError} If the element no longer exists
 */
export async function getElementCenterInWindow(this: LinuxDriver, elementId: string): Promise<{x: number; y: number}> {
  const {atspi} = this.requireApp();
  return await readElement(this, elementId, async (ref) => {
    const rect = await atspi.getExtents(ref, CoordType.Window);
    return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
  });
}

/**
 * Brings a window of the app to the front and gives it the keyboard focus, restoring it if it is minimized: the
 * current window if the app is the application under test and one is selected, else the active or first window.
 *
 * @throws {errors.UnsupportedOperationError} If the session cannot activate windows: no compositor channel, a helper
 *   without it, a window that cannot be told from the others of the application, or a compositor that does not give
 *   the focus
 * @throws {errors.NoSuchWindowError} If the application has no window, or the one to activate is closed or hidden
 */
export async function activateApplicationWindow(this: LinuxDriver, info: AppInfo): Promise<void> {
  const atspi = this.requireSession();
  const windows = await this.listOpenWindows(info.ref);
  const selected = this.getApplication()?.pid === info.pid ? this.currentWindowRef : null;
  const window = selected ? windows.find((w) => getRefKey(w.ref) === getRefKey(selected)) : pickDefaultWindow(windows);
  if (!window) {
    throw new errors.NoSuchWindowError('The application has no window');
  }
  const located = await locateWindowOf(this, window, atspi, info.pid);
  const activated = await this.helper.updateWindow(located.id, {activate: true});
  if (!activated.active) {
    throw new errors.UnsupportedOperationError('The compositor did not give the window the keyboard focus');
  }
}

const CLOSED_WINDOW_TIMEOUT_MS = 2000;
const CLOSED_WINDOW_POLL_MS = 100;

async function readElement<T>(
  driver: LinuxDriver,
  elementId: string,
  read: (ref: ObjectRef) => Promise<T>,
): Promise<T> {
  const ref = driver.elements.resolve(elementId);
  try {
    return await read(ref);
  } catch (e) {
    if (isGoneError(e)) {
      throw new errors.StaleElementReferenceError('The element no longer exists');
    }
    throw e;
  }
}

async function changeWindow(driver: LinuxDriver, change: WindowChange): Promise<W3CRect> {
  const located = await locateWindow(driver, await resolveCurrentWindow(driver));
  return buildRect(await driver.helper.updateWindow(located.id, change));
}

/**
 * The one way from a window of the application to that of the compositor, for every command that needs it.
 *
 * @returns The window of the compositor that the AT-SPI window stands for
 * @throws {errors.NoSuchWindowError} If the window is hidden or closed
 * @throws {errors.UnsupportedOperationError} If the session has no window channel, or the window cannot be told
 *   from the others of the application
 */
async function locateWindow(driver: LinuxDriver, window: WindowInfo): Promise<CompositorWindow> {
  const {atspi, appPid} = driver.requireApp();
  return await locateWindowOf(driver, window, atspi, appPid);
}

async function locateWindowOf(
  driver: LinuxDriver,
  window: WindowInfo,
  atspi: AtspiSession,
  appPid: number | null,
): Promise<CompositorWindow> {
  // A hidden window has no title of its own left, so another window of the compositor would be taken for it
  if (window.hidden) {
    throw new errors.NoSuchWindowError('The window is hidden');
  }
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
  // Likewise for one that the compositor dropped and the toolkit still shows
  if (driver.closeRequests.get(getRefKey(window.ref)) && match.window.title !== window.name) {
    throw new errors.NoSuchWindowError('The window was closed');
  }
  return match.window;
}

const buildRect = ({frame: {x, y, width, height}}: CompositorWindow): W3CRect => ({x, y, width, height});

async function resolveCurrentWindow(driver: LinuxDriver): Promise<WindowInfo> {
  const {appRef} = driver.requireApp();
  const windows = await driver.listOpenWindows(appRef);
  const selected = driver.currentWindowRef;
  const found = selected ? windows.find((w) => getRefKey(w.ref) === getRefKey(selected)) : pickDefaultWindow(windows);
  if (!found) {
    throw new errors.NoSuchWindowError(selected ? 'The current window was closed' : 'The application has no window');
  }
  return found;
}

/** @returns The active window, else the first one; a hidden one only if there is no other */
function pickDefaultWindow(windows: WindowInfo[]): WindowInfo | undefined {
  const shown = windows.filter((w) => !w.hidden);
  return shown.find((w) => w.active) ?? shown[0] ?? windows[0];
}

/** Drivers that have logged a failure of the compositor channel; the next ones are only logged for debugging */
const warned = new WeakSet<LinuxDriver>();

function reportCompositorFailure(driver: LinuxDriver, error: Error): void {
  const message = `Cannot read the window from the compositor, using what the toolkit reports: ${error.message}`;
  if (warned.has(driver)) {
    driver.log.debug(message);
  } else {
    warned.add(driver);
    driver.log.warn(message);
  }
}
