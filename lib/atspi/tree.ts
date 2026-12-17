import {DOMImplementation, XMLSerializer} from '@xmldom/xmldom';
import type {Document, Element} from '@xmldom/xmldom';

import type {NodeInfo} from './walker.js';

/** States that are exposed as `true`/`false` attributes for convenient XPath queries */
const BOOLEAN_STATES = ['enabled', 'showing', 'visible', 'focused', 'selected', 'checked', 'editable'] as const;

/** Whether the object accepts input: toolkits differ in whether they set `enabled`, `sensitive` or both */
export const isEnabled = (states: readonly string[]): boolean =>
  states.includes('enabled') || states.includes('sensitive');

/** Drops characters that XML 1.0 cannot represent; apps may put anything into names */
const xmlSafe = (value: string): string =>
  // oxlint-disable-next-line no-control-regex -- the point is to match control characters
  value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');

/** XML tag for an AT-SPI role name. `push button` becomes `push_button`, as in KDE's selenium-webdriver-at-spi */
export function roleToTag(role: string): string {
  return role.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^([^A-Za-z_])/, '_$1');
}

/** The XML form of an accessibility tree plus the way back to the accessible objects */
export interface TreeDocument {
  doc: Document;
  /** Maps each XML element back to the accessible object it was built from */
  nodes: WeakMap<Element, NodeInfo>;
  root: Element;
}

/** Builds an XML document of the accessibility tree; see docs/reference/element-attributes.md */
export function buildDocument(tree: NodeInfo): TreeDocument {
  const doc = new DOMImplementation().createDocument(null, '', null);
  const nodes = new WeakMap<Element, NodeInfo>();

  const build = (info: NodeInfo): Element => {
    const el = doc.createElement(roleToTag(info.roleName));
    nodes.set(el, info);
    el.setAttribute('name', xmlSafe(info.name));
    el.setAttribute('role', info.roleName);
    el.setAttribute('description', xmlSafe(info.description));
    el.setAttribute('accessibility-id', xmlSafe(info.accessibleId));
    if (!info.partial) {
      for (const state of BOOLEAN_STATES) {
        // GTK sets `sensitive` but not `enabled`, Qt sets both
        const on = state === 'enabled' ? isEnabled(info.states) : info.states.includes(state);
        el.setAttribute(state, String(on));
      }
      el.setAttribute('states', info.states.join(' '));
      el.setAttribute('interfaces', info.interfaces.join(' '));
    }
    for (const child of info.children) {
      el.appendChild(build(child));
    }
    return el;
  };

  const root = build(tree);
  doc.appendChild(root);
  return {doc, nodes, root};
}

/** Indented XML, as returned by `getPageSource` */
export function serializePretty(doc: Document): string {
  const serializer = new XMLSerializer();
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  const write = (el: Element, depth: number): void => {
    const indent = '  '.repeat(depth);
    const kids = Array.from({length: el.childNodes.length}, (_, i) => el.childNodes.item(i)).filter(
      (n): n is Element => n?.nodeType === 1,
    );
    // Serialize the opening tag by cloning without children
    const shallow = el.cloneNode(false) as Element;
    const open = serializer.serializeToString(shallow);
    if (kids.length === 0) {
      lines.push(`${indent}${open}`);
      return;
    }
    lines.push(`${indent}${open.replace(/\/>$/, '>')}`);
    for (const kid of kids) {
      write(kid, depth + 1);
    }
    lines.push(`${indent}</${el.tagName}>`);
  };
  if (doc.documentElement) {
    write(doc.documentElement, 0);
  }
  return lines.join('\n');
}
