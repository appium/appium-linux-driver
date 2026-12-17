import {convertToDriverError} from './input.js';
import type {HelperRequester} from './input.js';

/** A position and size in logical pixels of the compositor space */
export interface CompositorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A top-level window as the compositor reports it */
export interface CompositorWindow {
  /** Stable for the life of the window */
  id: string;
  pid: number;
  title: string;
  resourceClass: string;
  desktopFile: string;
  /** The window with its decorations; what a change sets */
  frame: CompositorRect;
  /** The content area, whose origin the AT-SPI window coordinates are relative to */
  client: CompositorRect;
  /** A menu, tooltip or other transient surface */
  popup: boolean;
  minimized: boolean;
  fullscreen: boolean;
  maximized: boolean;
}

/** What to change of a window; a field that is left out stays as it is */
export type WindowChange = Partial<CompositorRect> & {
  maximized?: boolean;
  minimized?: boolean;
  fullscreen?: boolean;
};

/** The result of `matchWindow`: the window, or why none could be told */
export type WindowMatch = {window: CompositorWindow} | {problem: string};

/** Window geometry through the native helper. The helper's errors are reported as W3C driver errors */
export class HelperWindows {
  constructor(private readonly helper: HelperRequester) {}

  /**
   * @param pid - The process that owns the windows
   * @returns The windows of the process, with the transient ones (menus, tooltips) among them
   * @throws {errors.UnsupportedOperationError} If the session has no way to read windows, e.g. GNOME's Mutter
   */
  async list(pid: number): Promise<CompositorWindow[]> {
    const result = await this.send<{windows: CompositorWindow[]}>('window.list', {pid});
    return result.windows;
  }

  /**
   * Changes the window and waits for the application to follow.
   *
   * @param id - The id of a window from `list`
   * @param change - The fields to change
   * @returns The window after the change; a size that the application refuses is not the one asked for
   * @throws {errors.NoSuchWindowError} If the window is gone
   * @throws {errors.InvalidArgumentError} If a value is invalid, e.g. a width of 0
   * @throws {errors.UnsupportedOperationError} If the session has no way to change windows
   */
  async update(id: string, change: WindowChange): Promise<CompositorWindow> {
    const result = await this.send<{window: CompositorWindow}>('window.update', {id, ...change});
    return result.window;
  }

  private async send<T>(method: string, params: Record<string, unknown>): Promise<T> {
    try {
      return await this.helper.request<T>(method, params);
    } catch (e) {
      throw convertToDriverError(e);
    }
  }
}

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
      : {problem: `The compositor has no window titled '${name}' among the ${own.length} of the application`};
  }
  const sized = size ? named.filter((w) => w.client.width === size.width && w.client.height === size.height) : [];
  return sized.length === 1
    ? {window: sized[0]}
    : {problem: `${named.length} windows of the application are titled '${name}', which does not tell them apart`};
}
