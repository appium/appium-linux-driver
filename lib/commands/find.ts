import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';
import {ConditionUnmetError, waitForCondition} from 'asyncbox';

import {ElementGoneError} from '../atspi/index.js';
import type {ObjectRef} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';
import {InvalidLocatorError} from '../locators/index.js';
import {ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING, readElementsCacheOverflowPolicy} from '../settings.js';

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

  let matches: ObjectRef[] = [];
  try {
    await waitForCondition(async () => (matches = await search()).length > 0, {
      waitMs: Number(this.implicitWaitMs) || 0,
      intervalMs: POLL_INTERVAL_MS,
    });
  } catch (e) {
    // Errors of a polling round (stale context, bus failure) surface; only running out of time does not
    if (!ConditionUnmetError.is(e)) {
      throw translateLookupError(e);
    }
  }
  const wrap = (ref: ObjectRef) => util.wrapElement(this.elements.register(ref));
  if (mult) {
    const {refs, truncated} = limitMatches.call(this, matches, strategy, selector);
    if (truncated) {
      this.log.warn(`${matches.length} elements match ${strategy} '${selector}'; returning the first ${refs.length}`);
    }
    return this.elements.registerAll(refs).map((id) => util.wrapElement(id));
  }
  if (matches.length === 0) {
    throw new errors.NoSuchElementError(`No element matches ${strategy} '${selector}'`);
  }
  return wrap(matches[0]);
}

/**
 * @returns The matches that the registry can hold
 * @throws {errors.InvalidArgumentError} If there are more and the policy of the session is to fail
 */
function limitMatches(
  this: LinuxDriver,
  matches: ObjectRef[],
  strategy: string,
  selector: string,
): {refs: ObjectRef[]; truncated: boolean} {
  try {
    return this.elements.limitMatches(matches, readElementsCacheOverflowPolicy(this.settings));
  } catch (e) {
    if (!(e instanceof errors.InvalidArgumentError)) {
      throw e;
    }
    const max = this.elements.maxSize;
    throw new errors.InvalidArgumentError(
      `${matches.length} elements match ${strategy} '${selector}', but only ${max} can be remembered. ` +
        `Narrow the locator, or set the '${ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING}' setting to 'truncate' ` +
        `to get only the first ${max} (the default is 'throw')`,
    );
  }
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
