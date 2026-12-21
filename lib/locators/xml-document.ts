import {DOMImplementation} from '@xmldom/xmldom';
import type {Document, Element} from '@xmldom/xmldom';

/** An element of a document to build, free of anything about what it stands for */
export interface XmlNode {
  tag: string;
  /** In the order in which they are written */
  attributes: Record<string, string>;
  children: XmlNode[];
}

/** A built document */
export interface XmlDocument {
  doc: Document;
  root: Element;
  /** Position of each element in document order, the root being 0 */
  positions: WeakMap<Element, number>;
}

/** @returns The document of the tree; characters that XML cannot represent are left out of the values */
export function buildDocument(tree: XmlNode): XmlDocument {
  const doc = new DOMImplementation().createDocument(null, '', null);
  const positions = new WeakMap<Element, number>();
  let next = 0;

  const build = (node: XmlNode): Element => {
    const el = doc.createElement(node.tag);
    positions.set(el, next++);
    for (const [name, value] of Object.entries(node.attributes)) {
      el.setAttribute(name, stripInvalidXmlChars(value));
    }
    for (const child of node.children) {
      el.appendChild(build(child));
    }
    return el;
  };

  const root = build(tree);
  doc.appendChild(root);
  return {doc, root, positions};
}

/** Drops characters that XML 1.0 cannot represent; apps may put anything into names */
const stripInvalidXmlChars = (value: string): string =>
  // oxlint-disable-next-line no-control-regex -- the point is to match control characters
  value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
