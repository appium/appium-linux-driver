import type {LinuxDriver} from '../driver.js';
import type {DisplayInfo} from '../helper/index.js';

declare module '../driver.js' {
  interface LinuxDriver {
    linuxListDisplays(): Promise<DisplayInfo[]>;
  }
}

/**
 * Lists the monitors of the session. KDE (KWin) and GNOME (Mutter) both tell them to the helper, so no extension is needed.
 *
 * @returns `{id, name, rect: {x, y, width, height}, pixelWidth, pixelHeight, scale, primary}` per monitor, ordered by position; the
 *   position and size are in the logical pixels that pointer, window and screenshot coordinates use
 * @throws {errors.UnsupportedOperationError} If the session has no Wayland display to ask
 */
export async function linuxListDisplays(this: LinuxDriver): Promise<DisplayInfo[]> {
  return await this.helper.listDisplays();
}
