import {buildDocument, serializePretty} from '../atspi/tree.js';
import {walkTree} from '../atspi/walker.js';
import type {LinuxDriver} from '../driver.js';
import {log} from '../logger.js';

declare module '../driver.js' {
  interface LinuxDriver {
    getPageSource(): Promise<string>;
  }
}

export async function getPageSource(this: LinuxDriver): Promise<string> {
  const {atspi, appRef} = this.requireApp();
  const tree = await walkTree(atspi.a11y, appRef, {onWarning: (m) => log.debug(m)});
  return serializePretty(buildDocument(tree).doc);
}
