import type {LinuxDriver} from '../driver.js';

declare module '../driver.js' {
  interface LinuxDriver {
    getPageSource(): Promise<string>;
  }
}

/** @returns The accessibility tree of the app (or of the current window, see `setWindow`) as indented XML */
export async function getPageSource(this: LinuxDriver): Promise<string> {
  const {atspi, appRef} = this.requireApp();
  return await this.withSearchWindow(
    async (window) => await atspi.readPageSource({appRef, window}, (m) => this.log.debug(m)),
  );
}
