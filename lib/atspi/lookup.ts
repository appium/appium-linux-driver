import {util} from 'appium/support.js';

import {InvalidLocatorError, buildDocument} from '../locators/index.js';
import type {XPathRunner} from '../locators/index.js';
import {isGoneError} from './element-ops.js';
import {searchTree} from './lazy-search.js';
import {SUPPORTED_STRATEGIES, buildLazyQuery} from './strategies.js';
import type {LazyQuery} from './strategies.js';
import type {AtspiTransport, ObjectRef} from './transport.js';
import {getFieldsForAttributes, listNodes, serializePretty, buildXmlNode} from './tree.js';
import {walkTree} from './walker.js';
import {listScopeChildren, walkWindowScope} from './windows.js';

/** Where a lookup or the page source reads */
export interface LookupScope {
  /** Root accessible of the application */
  appRef: ObjectRef;
  /** Limits the lookup to this window and its transient objects; null covers the whole application */
  window: ObjectRef | null;
  /** Limits the lookup to the descendants of this element, whatever the window is */
  context?: ObjectRef | null;
}

/** Hooks of a lookup */
export interface LookupOptions {
  /** Returns at most the first match in document order, and stops reading when it is certain which one it is */
  first?: boolean;
  /** Receives non-fatal problems, e.g. an object that vanished while the tree was read */
  onWarning?: (message: string) => void;
}

/** Thrown when the element that a lookup was limited to does not exist (anymore) */
export class ElementGoneError extends Error {
  constructor(message = 'The context element no longer exists') {
    super(message);
    this.name = 'ElementGoneError';
  }
}

/**
 * Parses the locator once, so that a lookup can be repeated without parsing it again.
 *
 * @param t - The AT-SPI bus transport
 * @param xpath - Evaluates the `xpath` strategy
 * @param strategy - Locator strategy, one of `SUPPORTED_STRATEGIES`
 * @param selector - Locator value
 * @param options - Early exit and warning hook
 * @returns A function that reads the tree in the scope and returns the matching objects in document order
 * @throws {InvalidLocatorError} If the strategy is unknown or the selector is malformed
 *   (an XPath that fails to evaluate is reported when the function runs)
 */
export function prepareLookup(
  t: AtspiTransport,
  xpath: XPathRunner,
  strategy: string,
  selector: string,
  options: LookupOptions = {},
): (scope: LookupScope) => Promise<ObjectRef[]> {
  let read: (scope: LookupScope) => Promise<ObjectRef[]>;
  if (strategy === 'xpath') {
    read = createXPathLookup(t, xpath, selector, options);
  } else {
    const query = buildLazyQuery(strategy, selector);
    if (!query) {
      throw new InvalidLocatorError(`the strategy is not supported; use one of: ${SUPPORTED_STRATEGIES.join(', ')}`, {
        strategy,
      });
    }
    read = createLazyLookup(t, query, options);
  }
  return async (scope) => {
    try {
      return await read(scope);
    } catch (e) {
      // The message of a locator error quotes the selector, which may look like that of a vanished object
      const isGone = scope.context && !(e instanceof InvalidLocatorError) && isGoneError(e);
      throw isGone ? new ElementGoneError() : e;
    }
  };
}

/**
 * @param t - The AT-SPI bus transport
 * @param scope - What to read: the window, or the whole application
 * @param onWarning - Receives non-fatal problems
 * @returns The accessibility tree of the scope as indented XML
 * @throws {WindowGoneError} If the window of the scope does not exist anymore
 */
export async function readPageSource(
  t: AtspiTransport,
  scope: Omit<LookupScope, 'context'>,
  onWarning?: (message: string) => void,
): Promise<string> {
  return serializePretty(
    buildDocument(buildXmlNode(await walkWindowScope(t, scope.appRef, scope.window, {onWarning}))).doc,
  );
}

/** Reads only what the query looks at and stops early where it can */
function createLazyLookup(
  t: AtspiTransport,
  query: LazyQuery,
  options: LookupOptions,
): (scope: LookupScope) => Promise<ObjectRef[]> {
  return async ({appRef, window, context}) => {
    const searchScope = context
      ? {root: context}
      : {root: appRef, children: (await listScopeChildren(t, appRef, window)) ?? undefined};
    return await searchTree(
      t,
      searchScope,
      {...query, includesRoot: query.includesRoot && !context},
      {limit: options.first ? 1 : undefined, onWarning: options.onWarning},
    );
  };
}

/** Builds the XML document of the scope, but reads only the attributes that the expression looks at */
function createXPathLookup(
  t: AtspiTransport,
  xpath: XPathRunner,
  expression: string,
  options: LookupOptions,
): (scope: LookupScope) => Promise<ObjectRef[]> {
  const {onWarning} = options;
  return async ({appRef, window, context}) => {
    // Every skipped group of attributes saves a D-Bus call per node
    const walkOptions = {fields: getFieldsForAttributes(await xpath.readAttributes(expression)), onWarning};
    const tree = context
      ? await walkTree(t, context, walkOptions)
      : await walkWindowScope(t, appRef, window, walkOptions);
    const {positions, skipped} = await xpath.select(buildXmlNode(tree), expression, {
      excludeRoot: Boolean(context),
      first: options.first,
    });
    if (skipped > 0) {
      onWarning?.(`Skipped ${util.pluralize('non-node item', skipped, true)} matched by XPath '${expression}'`);
    }
    const nodes = listNodes(tree);
    return positions.map((position) => nodes[position].ref);
  };
}
