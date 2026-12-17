import {DOMImplementation} from '@xmldom/xmldom';
import type {Element} from '@xmldom/xmldom';
import fontoxpath from 'fontoxpath';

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
