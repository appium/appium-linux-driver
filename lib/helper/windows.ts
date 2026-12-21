import {convertToDriverError} from './request.js';
import type {HelperRequester} from './request.js';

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
  /** Whether the window has the keyboard focus in the compositor; missing if the helper or the extension cannot tell (before protocol 9) */
  active?: boolean;
}

/** What to change of a window; a field that is left out stays as it is */
export type WindowChange = Partial<CompositorRect> & {
  maximized?: boolean;
  minimized?: boolean;
  fullscreen?: boolean;
  /** Bring the window back from minimized and give it the keyboard focus; needs protocol 9 */
  activate?: true;
};

/** Window geometry through the native helper. The helper's errors are reported as W3C driver errors */
export class HelperWindows {
  constructor(private readonly helper: HelperRequester) {}

  /**
   * @param pid - The process that owns the windows
   * @returns The windows of the process, with the transient ones (menus, tooltips) among them
   * @throws {errors.UnsupportedOperationError} If the session has no way to read windows, e.g. GNOME without the extension of the driver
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

  /**
   * Asks the window to close and waits for it to go away.
   *
   * @param id - The id of a window from `list`
   * @returns Whether the window is gone; an application may keep it, e.g. to ask about unsaved changes
   * @throws {errors.NoSuchWindowError} If the window was gone already
   * @throws {errors.UnsupportedOperationError} If the session has no way to close windows
   */
  async close(id: string): Promise<boolean> {
    const result = await this.send<{closed: boolean}>('window.close', {id});
    return result.closed;
  }

  private async send<T>(method: string, params: Record<string, unknown>): Promise<T> {
    try {
      return await this.helper.request<T>(method, params);
    } catch (e) {
      throw convertToDriverError(e);
    }
  }
}
