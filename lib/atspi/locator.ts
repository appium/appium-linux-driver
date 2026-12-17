import type {Element} from '@xmldom/xmldom';
import xpath from 'xpath';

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

/** Evaluates the expression and returns the matching accessible objects in document order */
export function selectNodes(tree: TreeDocument, expression: string, excludeRoot = false): NodeInfo[] {
  const result = xpath.select(expression, tree.doc as unknown as Node);
  if (!Array.isArray(result)) {
    throw new TypeError(`XPath '${expression}' must select nodes, but it evaluated to a ${typeof result} value`);
  }
  const infos: NodeInfo[] = [];
  for (const node of result as unknown as Element[]) {
    const info = tree.nodes.get(node);
    if (info && !(excludeRoot && node === tree.root)) {
      infos.push(info);
    }
  }
  return infos;
}
