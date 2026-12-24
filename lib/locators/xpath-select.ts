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

/** What an expression selected */
export interface Selection {
  /** Positions of the selected elements, each once, in the order of the result */
  positions: number[];
  /** How many items of the result were not nodes and got skipped, as far as the result was read */
  skipped: number;
}

/**
 * Evaluates the expression (XPath 2.0 and newer, up to 3.1) on the document.
 *
 * @param document - The document built by `buildDocument`
 * @param expression - The XPath expression
 * @throws {InvalidLocatorError} If the expression is malformed or fails to evaluate
 */
export async function selectElements(
  {doc, root, positions}: XmlDocument,
  expression: string,
  {excludeRoot = false, first = false}: SelectOptions = {},
): Promise<Selection> {
  // oxlint-disable-next-line import/no-named-as-default-member -- fontoxpath is CommonJS: Node ESM sees no named exports
  const {evaluateXPath} = fontoxpath;
  const context = excludeRoot ? root : doc;
  // A sequence can repeat a node without limit, e.g. `for $i in 1 to 1000000 return /*`
  const selected = new Set<number>();
  let skipped = 0;
  try {
    // The iterator is the only result type that fontoxpath evaluates item by item
    const items = evaluateXPath(expression, context as unknown as Node, null, null, evaluateXPath.ASYNC_ITERATOR_TYPE);
    for await (const item of items) {
      if (!isNode(item)) {
        skipped++;
        continue;
      }
      const position = positions.get(item as unknown as Element);
      if (position !== undefined && !(excludeRoot && (item as unknown) === root)) {
        selected.add(position);
        if (first) {
          break;
        }
      }
    }
  } catch (e) {
    throw new InvalidLocatorError((e as Error).message, {selector: expression, strategy: 'xpath'});
  }
  return {positions: [...selected], skipped};
}

function isNode(item: unknown): item is Node {
  return typeof item === 'object' && item !== null && 'nodeType' in item;
}
