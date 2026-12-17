import {buildDocument, serializePretty} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';

declare module '../driver.js' {
  interface LinuxDriver {
    getPageSource(): Promise<string>;
  }
}

/** @returns The accessibility tree of the app (or of the current window, see `setWindow`) as indented XML */
export async function getPageSource(this: LinuxDriver): Promise<string> {
  return serializePretty(buildDocument(await this.walkScope()).doc);
}
