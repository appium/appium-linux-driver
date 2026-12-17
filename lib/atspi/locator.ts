import type {Element} from '@xmldom/xmldom';
import fontoxpath from 'fontoxpath';

import type {TreeDocument} from './tree.js';
import {roleToTag} from './tree.js';
import type {NodeInfo} from './walker.js';

/**
 * Role names come from the numeric role id, so a button is `button` in GTK and Qt alike. Toolkits disagree on the
 * strings they send (Qt/ATK: `push button`), so the legacy ATK spellings are accepted by the `class name` locator.
 */
const LEGACY_ROLE_NAMES: Readonly<Record<string, string>> = {
  'push button': 'button',
  push_button: 'button',
};

/** Locator strategies that `toXPath` understands */
export const SUPPORTED_STRATEGIES = ['xpath', 'id', 'accessibility id', 'name', 'class name'] as const;

/** Quotes a string as an XPath 1.0 literal, handling values that contain both quote kinds */
export function xpathLiteral(value: string): string {
  if (!value.includes('"')) {
    return `"${value}"`;
  }
  if (!value.includes("'")) {
    return `'${value}'`;
  }
  return `concat(${value
    .split('"')
    .map((part) => `"${part}"`)
    .join(`, '"', `)})`;
}

/** Translates a W3C/Appium locator to an XPath expression over the tree built by `buildDocument` */
export function toXPath(strategy: string, selector: string): string {
  const lit = xpathLiteral(selector);
  switch (strategy) {
    case 'xpath':
      return selector;
    case 'id':
      return `//*[@accessibility-id=${lit}]`;
    case 'accessibility id':
      return `//*[@accessibility-id=${lit} or @name=${lit}]`;
    case 'name':
      return `//*[@name=${lit}]`;
    case 'class name':
      return `//*[@role=${xpathLiteral(LEGACY_ROLE_NAMES[selector] ?? selector)} or local-name()=${xpathLiteral(roleToTag(LEGACY_ROLE_NAMES[selector] ?? selector))}]`;
    default:
      throw new Error(`Unsupported locator strategy '${strategy}'`);
  }
}

/** Attributes that exist only in a full tree read: the states and the interfaces */
const STATE_ATTRIBUTES =
  /\b(?:enabled|showing|visible|focused|selected|checked|editable|states|interfaces)\b|@\s*\*|attribute\s*(?:::|\()/;

/**
 * @param expression - An XPath expression
 * @returns Whether it may read the states or interfaces of elements; false means that a walk with
 *   `detail: 'identity'` yields the same result. Errs on the side of true.
 */
export function needsStateAttributes(expression: string): boolean {
  return STATE_ATTRIBUTES.test(expression);
}

/**
 * Evaluates the expression (XPath 2.0 and newer, up to 3.1) and returns the matching accessible objects in document order.
 *
 * @param tree - The tree built by `buildDocument`
 * @param expression - The XPath expression; it must select nodes
 * @param excludeRoot - For element-scoped lookups: the root element becomes the XPath context node, so `./button`
 *   and `*` mean its children, and it is left out of the result
 * @throws {Error} If the expression is malformed or does not select nodes
 */
export function selectNodes(tree: TreeDocument, expression: string, excludeRoot = false): NodeInfo[] {
  // oxlint-disable-next-line import/no-named-as-default-member -- fontoxpath is CommonJS: Node ESM sees no named exports
  const {evaluateXPath} = fontoxpath;
  const context = excludeRoot ? tree.root : tree.doc;
  const result = evaluateXPath(expression, context as unknown as Node, null, null, evaluateXPath.ALL_RESULTS_TYPE);
  const infos: NodeInfo[] = [];
  for (const item of result as unknown[]) {
    if (!isNode(item)) {
      throw new TypeError(`XPath '${expression}' must select nodes, but it evaluated to a ${typeof item} value`);
    }
    const info = tree.nodes.get(item as unknown as Element);
    if (info && !(excludeRoot && (item as unknown) === tree.root)) {
      infos.push(info);
    }
  }
  return infos;
}

function isNode(item: unknown): item is Node {
  return typeof item === 'object' && item !== null && 'nodeType' in item;
}
