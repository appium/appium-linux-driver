import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';
import {sleep} from 'asyncbox';

import {ElementGoneError} from '../atspi/index.js';
import type {ObjectRef} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';
import {InvalidLocatorError} from '../locators/index.js';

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
 * @throws {errors.InvalidSelectorError} If the strategy is unknown or the selector cannot be used
 * @throws {errors.NoSuchElementError} If a single element is requested and nothing matches
 * @throws {errors.StaleElementReferenceError} If the element to search in does not exist anymore
 */
export async function findElOrEls(
  this: LinuxDriver,
  strategy: string,
  selector: string,
  mult: boolean,
  context?: string,
): Promise<any> {
  // Web view elements are located by Chromedriver using the standard W3C strategies
  if (this.chromedriver) {
    const endpoint = `/element${context ? `/${util.unwrapElement(context)}/element` : ''}${mult ? 's' : ''}`;
    return await this.chromedriver.jwproxy.command(endpoint, 'POST', {using: strategy, value: selector});
  }
  const {atspi, appRef} = this.requireApp();
  const contextRef = context ? this.elements.resolve(util.unwrapElement(context)) : null;
  let search: () => Promise<ObjectRef[]>;
  try {
    const lookUp = atspi.prepareLookup(strategy, selector, {first: !mult, onWarning: (m) => this.log.debug(m)});
    search = async () =>
      await this.withSearchWindow(async (window) => await lookUp({appRef, window, context: contextRef}));
  } catch (e) {
    throw translateLookupError(e);
  }

  let matches: ObjectRef[];
  try {
    matches = await search();
    const deadline = Date.now() + (Number(this.implicitWaitMs) || 0);
    // Errors of a polling round (stale context, bus failure) must surface, so no waitForCondition here
    while (matches.length === 0 && Date.now() < deadline) {
      await sleep(Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
      matches = await search();
    }
  } catch (e) {
    throw translateLookupError(e);
  }
  const wrap = (ref: ObjectRef) => util.wrapElement(this.elements.register(ref));
  if (mult) {
    return matches.map(wrap);
  }
  if (matches.length === 0) {
    throw new errors.NoSuchElementError(`No element matches ${strategy} '${selector}'`);
  }
  return wrap(matches[0]);
}

/** @returns The W3C error for a failure of a lookup; other failures stay as they are */
function translateLookupError(e: unknown): unknown {
  if (e instanceof InvalidLocatorError) {
    return new errors.InvalidSelectorError(e.message);
  }
  if (e instanceof ElementGoneError) {
    return new errors.StaleElementReferenceError(e.message);
  }
  return e;
}
