import type {Element} from '@xmldom/xmldom';
import fontoxpath from 'fontoxpath';

import {InvalidLocatorError} from './errors.js';
import type {XmlDocument} from './xml-document.js';

/** How to evaluate an expression */
export interface SelectOptions {
  /**
   * For element-scoped lookups: the root element becomes the XPath context node, so `./button` and `*` mean its
   * children, and it is left out of the result
   */
  excludeRoot?: boolean;
  /** Stops at the first element of the result, without looking at the rest of it */
  first?: boolean;
}

/**
 * Evaluates the expression (XPath 2.0 and newer, up to 3.1) on the document.
 *
 * @param document - The document built by `buildDocument`
 * @param expression - The XPath expression; it must select elements
 * @returns The positions of the selected elements, each once, in the order of the result
 * @throws {InvalidLocatorError} If the expression is malformed, fails to evaluate or selects anything but elements
 */
export async function selectElements(
  {doc, root, positions}: XmlDocument,
  expression: string,
  {excludeRoot = false, first = false}: SelectOptions = {},
): Promise<number[]> {
  // oxlint-disable-next-line import/no-named-as-default-member -- fontoxpath is CommonJS: Node ESM sees no named exports
  const {evaluateXPath} = fontoxpath;
  const context = excludeRoot ? root : doc;
  const fail = (reason: string) => new InvalidLocatorError(reason, {selector: expression, strategy: 'xpath'});
  // A sequence can repeat a node without limit, e.g. `for $i in 1 to 1000000 return /*`
  const selected = new Set<number>();
  try {
    // The iterator is the only result type that fontoxpath evaluates item by item
    const items = evaluateXPath(expression, context as unknown as Node, null, null, evaluateXPath.ASYNC_ITERATOR_TYPE);
    for await (const item of items) {
      // Only the elements of the document have a position; W3C makes anything else an invalid selector
      const position = positions.get(item as Element);
      if (position === undefined) {
        throw fail(`The expression must select elements, but it selects ${describeItem(item)}`);
      }
      if (!(excludeRoot && item === root)) {
        selected.add(position);
        if (first) {
          break;
        }
      }
    }
  } catch (e) {
    throw e instanceof InvalidLocatorError ? e : fail((e as Error).message);
  }
  return [...selected];
}

function describeItem(item: unknown): string {
  const isNode = typeof item === 'object' && item !== null && 'nodeType' in item;
  return isNode ? 'a node that is not an element' : `a ${typeof item} value`;
}
