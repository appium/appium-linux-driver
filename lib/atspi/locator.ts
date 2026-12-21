import type {Element} from '@xmldom/xmldom';
import fontoxpath from 'fontoxpath';

import {InvalidLocatorError} from '../locators/index.js';
import type {TreeDocument} from './tree.js';
import type {NodeInfo} from './walker.js';

/**
 * Evaluates the expression (XPath 2.0 and newer, up to 3.1) and returns the matching accessible objects in document order.
 *
 * @param tree - The tree built by `buildDocument`
 * @param expression - The XPath expression; it must select nodes
 * @param excludeRoot - For element-scoped lookups: the root element becomes the XPath context node, so `./button`
 *   and `*` mean its children, and it is left out of the result
 * @throws {InvalidLocatorError} If the expression is malformed, fails to evaluate or does not select nodes
 */
export function selectNodes(tree: TreeDocument, expression: string, excludeRoot = false): NodeInfo[] {
  // oxlint-disable-next-line import/no-named-as-default-member -- fontoxpath is CommonJS: Node ESM sees no named exports
  const {evaluateXPath} = fontoxpath;
  const context = excludeRoot ? tree.root : tree.doc;
  let result: unknown[];
  try {
    result = evaluateXPath(expression, context as unknown as Node, null, null, evaluateXPath.ALL_RESULTS_TYPE);
  } catch (e) {
    throw new InvalidLocatorError((e as Error).message, {selector: expression, strategy: 'xpath'});
  }
  // A sequence can repeat a node without limit, e.g. `for $i in 1 to 1000000 return /*`
  const infos = new Set<NodeInfo>();
  for (const item of result) {
    if (!isNode(item)) {
      throw new InvalidLocatorError(`The expression must select nodes, but it evaluated to a ${typeof item} value`, {
        selector: expression,
        strategy: 'xpath',
      });
    }
    const info = tree.nodes.get(item as unknown as Element);
    if (info && !(excludeRoot && (item as unknown) === tree.root)) {
      infos.add(info);
    }
  }
  return [...infos];
}

function isNode(item: unknown): item is Node {
  return typeof item === 'object' && item !== null && 'nodeType' in item;
}
