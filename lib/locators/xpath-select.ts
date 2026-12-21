import type {Element} from '@xmldom/xmldom';
import fontoxpath from 'fontoxpath';

import {InvalidLocatorError} from './errors.js';
import type {XmlDocument} from './xml-document.js';

/**
 * Evaluates the expression (XPath 2.0 and newer, up to 3.1) on the document.
 *
 * @param document - The document built by `buildDocument`
 * @param expression - The XPath expression; it must select nodes
 * @param excludeRoot - For element-scoped lookups: the root element becomes the XPath context node, so `./button`
 *   and `*` mean its children, and it is left out of the result
 * @returns The positions of the selected elements, each once, in the order of the result
 * @throws {InvalidLocatorError} If the expression is malformed, fails to evaluate or does not select nodes
 */
export function selectElements({doc, root, positions}: XmlDocument, expression: string, excludeRoot = false): number[] {
  // oxlint-disable-next-line import/no-named-as-default-member -- fontoxpath is CommonJS: Node ESM sees no named exports
  const {evaluateXPath} = fontoxpath;
  const context = excludeRoot ? root : doc;
  let result: unknown[];
  try {
    result = evaluateXPath(expression, context as unknown as Node, null, null, evaluateXPath.ALL_RESULTS_TYPE);
  } catch (e) {
    throw new InvalidLocatorError((e as Error).message, {selector: expression, strategy: 'xpath'});
  }
  // A sequence can repeat a node without limit, e.g. `for $i in 1 to 1000000 return /*`
  const selected = new Set<number>();
  for (const item of result) {
    if (!isNode(item)) {
      throw new InvalidLocatorError(`The expression must select nodes, but it evaluated to a ${typeof item} value`, {
        selector: expression,
        strategy: 'xpath',
      });
    }
    const position = positions.get(item as unknown as Element);
    if (position !== undefined && !(excludeRoot && (item as unknown) === root)) {
      selected.add(position);
    }
  }
  return [...selected];
}

function isNode(item: unknown): item is Node {
  return typeof item === 'object' && item !== null && 'nodeType' in item;
}
