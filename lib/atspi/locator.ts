import {DOMImplementation} from '@xmldom/xmldom';
import type {Element} from '@xmldom/xmldom';
import fontoxpath from 'fontoxpath';

import type {TreeDocument} from './tree.js';
import {getRoleTag} from './tree.js';
import type {NodeInfo} from './walker.js';

/**
 * Role names come from the numeric role id, so a button is `button` in GTK and Qt alike. Toolkits disagree on the
 * strings they send (Qt/ATK: `push button`), so the legacy ATK spellings are accepted by the `class name` locator.
 */
const LEGACY_ROLE_NAMES: Readonly<Record<string, string>> = {
  'push button': 'button',
  push_button: 'button',
};

/** Locator strategies that `buildXPath` understands */
export const SUPPORTED_STRATEGIES = ['xpath', 'id', 'accessibility id', 'name', 'class name'] as const;

/** Quotes a string as an XPath 1.0 literal, handling values that contain both quote kinds */
export function quoteXPathLiteral(value: string): string {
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
export function buildXPath(strategy: string, selector: string): string {
  const lit = quoteXPathLiteral(selector);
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
      return `//*[@role=${quoteXPathLiteral(LEGACY_ROLE_NAMES[selector] ?? selector)} or local-name()=${quoteXPathLiteral(getRoleTag(LEGACY_ROLE_NAMES[selector] ?? selector))}]`;
    default:
      throw new Error(`Unsupported locator strategy '${strategy}'`);
  }
}

/** Functions that can see all attributes of an element without naming them */
const ATTRIBUTE_BLIND_FUNCTIONS = new Set(['serialize', 'deep-equal']);
const XQX = 'http://www.w3.org/2005/XQueryX';

/**
 * The attributes of the page source that the expression can read, so that the tree is read with just the data
 * behind them. Whatever cannot be told for sure counts as everything.
 *
 * @param expression - An XPath expression
 * @returns The names of the attributes, or 'all' for `@*`, `attribute::node()` and the like
 */
export function collectRequestedAttributes(expression: string): ReadonlySet<string> | 'all' {
  let ast: Element;
  try {
    // oxlint-disable-next-line import/no-named-as-default-member -- fontoxpath is CommonJS: Node ESM sees no named exports
    const {evaluateXPath, parseScript} = fontoxpath;
    const options = {language: evaluateXPath.XPATH_3_1_LANGUAGE};
    ast = parseScript(expression, options, AST_DOCUMENT as unknown as Document) as unknown as Element;
  } catch {
    return 'all'; // evaluating reports the syntax error
  }
  const names = new Set<string>();
  const stack: Element[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop() as Element;
    if (node.namespaceURI === XQX) {
      if (
        node.localName === 'functionCallExpr' &&
        ATTRIBUTE_BLIND_FUNCTIONS.has(getNodeText(getChildElement(node, 'functionName')))
      ) {
        return 'all';
      }
      if (node.localName === 'stepExpr' && getNodeText(getChildElement(node, 'xpathAxis')) === 'attribute') {
        const test = getChildElement(node, 'nameTest');
        if (!test || test.getAttributeNS(XQX, 'prefix')) {
          return 'all'; // a wildcard, a kind test or a namespaced name
        }
        names.add(getNodeText(test));
      }
    }
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 1) {
        stack.push(c as Element);
      }
    }
  }
  return names;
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

const AST_DOCUMENT = new DOMImplementation().createDocument(null, '', null);

function getChildElement(node: Element, localName: string): Element | null {
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 1 && (c as Element).localName === localName) {
      return c as Element;
    }
  }
  return null;
}

const getNodeText = (node: Element | null): string => node?.textContent ?? '';
