import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';
import {sleep} from 'asyncbox';

import {isGoneError, getFieldsForAttributes, searchTree, selectNodes, buildDocument, walkTree} from '../atspi/index.js';
import type {ObjectRef} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';
import {
  InvalidLocatorError,
  SUPPORTED_STRATEGIES,
  buildLazyQuery,
  collectRequestedAttributes,
} from '../locators/index.js';
import type {LazyQuery} from '../locators/index.js';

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
  try {
    return await lookUpElements(this, strategy, selector, mult, context);
  } catch (e) {
    // The W3C error for a locator that cannot be used; the message says what is wrong with it
    throw e instanceof InvalidLocatorError ? new errors.InvalidSelectorError(e.message) : e;
  }
}

async function lookUpElements(
  driver: LinuxDriver,
  strategy: string,
  selector: string,
  mult: boolean,
  context?: string,
): Promise<any> {
  const contextRef = context ? driver.elements.resolve(util.unwrapElement(context)) : null;
  const search = createSearch(driver, strategy, selector, contextRef, mult);

  let matches = await search();
  const deadline = Date.now() + (Number(driver.implicitWaitMs) || 0);
  // Errors of a polling round (stale context, bus failure) must surface, so no waitForCondition here
  while (matches.length === 0 && Date.now() < deadline) {
    await sleep(Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
    matches = await search();
  }
  const wrap = (ref: ObjectRef) => util.wrapElement(driver.elements.register(ref));
  if (mult) {
    return matches.map(wrap);
  }
  if (matches.length === 0) {
    throw new errors.NoSuchElementError(`No element matches ${strategy} '${selector}'`);
  }
  return wrap(matches[0]);
}

/** @returns A function that looks the elements up once, as a snapshot of the tree */
function createSearch(
  driver: LinuxDriver,
  strategy: string,
  selector: string,
  contextRef: ObjectRef | null,
  mult: boolean,
): () => Promise<ObjectRef[]> {
  if (strategy === 'xpath') {
    return createXPathSearch(driver, selector, contextRef);
  }
  const query = buildLazyQuery(strategy, selector);
  if (!query) {
    throw new InvalidLocatorError(`the strategy is not supported; use one of: ${SUPPORTED_STRATEGIES.join(', ')}`, {
      strategy,
    });
  }
  return createLazySearch(driver, query, contextRef, mult);
}

/** Reads only what the query looks at and stops early where it can */
function createLazySearch(
  driver: LinuxDriver,
  query: LazyQuery,
  contextRef: ObjectRef | null,
  mult: boolean,
): () => Promise<ObjectRef[]> {
  const {atspi} = driver.requireApp();
  return async () =>
    await guardContext(contextRef, async () => {
      const scope = contextRef ? {root: contextRef} : await driver.getSearchScope();
      return await searchTree(
        atspi.a11y,
        scope,
        {...query, includesRoot: query.includesRoot && !contextRef},
        {limit: mult ? undefined : 1, onWarning: (m) => driver.log.debug(m)},
      );
    });
}

function createXPathSearch(
  driver: LinuxDriver,
  expression: string,
  contextRef: ObjectRef | null,
): () => Promise<ObjectRef[]> {
  const {atspi} = driver.requireApp();
  // Only read what the expression looks at: every skipped group of attributes saves a D-Bus call per node
  const fields = getFieldsForAttributes(collectRequestedAttributes(expression));
  return async () => {
    const tree = await guardContext(contextRef, async () =>
      contextRef
        ? await walkTree(atspi.a11y, contextRef, {fields, onWarning: (m) => driver.log.debug(m)})
        : await driver.walkScope(fields),
    );
    return selectNodes(buildDocument(tree), expression, Boolean(contextRef)).map((n) => n.ref);
  };
}

/** A vanished context element is the caller's problem, not an empty result */
async function guardContext<T>(contextRef: ObjectRef | null, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (contextRef && isGoneError(e)) {
      throw new errors.StaleElementReferenceError(`The context element no longer exists`);
    }
    throw e;
  }
}
