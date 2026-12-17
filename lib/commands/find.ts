import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';
import {waitForCondition} from 'asyncbox';

import {isGoneError} from '../atspi/element-ops.js';
import {selectNodes, toXPath} from '../atspi/locator.js';
import {buildDocument} from '../atspi/tree.js';
import {walkTree} from '../atspi/walker.js';
import type {NodeInfo} from '../atspi/walker.js';
import type {LinuxDriver} from '../driver.js';

declare module '../driver.js' {
  interface LinuxDriver {
    findElOrEls(...args: Parameters<typeof findElOrEls>): ReturnType<typeof findElOrEls>;
  }
}

/**
 * Every lookup reads a fresh snapshot of the tree (a few ms to ~20 ms), so there is nothing to keep in sync.
 * Retries until the implicit wait timeout, as no server-side component does it for this driver.
 *
 * @param strategy - Locator strategy
 * @param selector - Locator value
 * @param mult - Whether to return all matches
 * @param context - Id of the element to search in; the whole app by default
 * @throws {errors.NoSuchElementError} If a single element is requested and nothing matches
 */
export async function findElOrEls(
  this: LinuxDriver,
  strategy: string,
  selector: string,
  mult: boolean,
  context?: string,
): Promise<any> {
  const {atspi, appRef} = this.requireApp();
  let expression: string;
  try {
    expression = toXPath(strategy, selector);
  } catch (e) {
    throw new errors.InvalidSelectorError((e as Error).message);
  }
  const scope = context ? this.elements.resolve(util.unwrapElement(context)) : appRef;

  const search = async (): Promise<NodeInfo[]> => {
    let tree: NodeInfo;
    try {
      tree = await walkTree(atspi.a11y, scope, {onWarning: (m) => this.log.debug(m)});
    } catch (e) {
      if (context && isGoneError(e)) {
        throw new errors.StaleElementReferenceError(`The context element no longer exists`);
      }
      throw e;
    }
    try {
      return selectNodes(buildDocument(tree), expression, Boolean(context));
    } catch (e) {
      throw new errors.InvalidSelectorError(`Invalid XPath '${expression}': ${(e as Error).message}`);
    }
  };

  let matches = await search();
  const implicitMs = Number(this.implicitWaitMs) || 0;
  if (matches.length === 0 && implicitMs > 0) {
    try {
      await waitForCondition(async () => (matches = await search()).length > 0, {waitMs: implicitMs, intervalMs: 300});
    } catch {
      // fall through with no matches
    }
  }
  const wrap = (info: NodeInfo) => util.wrapElement(this.elements.register(info.ref));
  if (mult) {
    return matches.map(wrap);
  }
  if (matches.length === 0) {
    throw new errors.NoSuchElementError(`No element matches ${strategy} '${selector}'`);
  }
  return wrap(matches[0]);
}
