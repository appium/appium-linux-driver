import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';
import {sleep} from 'asyncbox';

import {
  isGoneError,
  getFieldsForAttributes,
  collectRequestedAttributes,
  selectNodes,
  buildXPath,
  buildDocument,
  walkTree,
} from '../atspi/index.js';
import type {NodeInfo} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';

const POLL_INTERVAL_MS = 300;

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
 * @param context - Id of the element to search in; the current window (or the whole app) by default
 * @throws {errors.NoSuchElementError} If a single element is requested and nothing matches
 */
export async function findElOrEls(
  this: LinuxDriver,
  strategy: string,
  selector: string,
  mult: boolean,
  context?: string,
): Promise<any> {
  const {atspi} = this.requireApp();
  let expression: string;
  try {
    expression = buildXPath(strategy, selector);
  } catch (e) {
    throw new errors.InvalidSelectorError((e as Error).message);
  }
  // Only read what the expression looks at: every skipped group of attributes saves a D-Bus call per node
  const fields = getFieldsForAttributes(collectRequestedAttributes(expression));
  const contextRef = context ? this.elements.resolve(util.unwrapElement(context)) : null;

  const search = async (): Promise<NodeInfo[]> => {
    let tree: NodeInfo;
    try {
      tree = contextRef
        ? await walkTree(atspi.a11y, contextRef, {fields, onWarning: (m) => this.log.debug(m)})
        : await this.walkScope(fields);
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
  const deadline = Date.now() + (Number(this.implicitWaitMs) || 0);
  // Errors of a polling round (stale context, bus failure) must surface, so no waitForCondition here
  while (matches.length === 0 && Date.now() < deadline) {
    await sleep(Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
    matches = await search();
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
