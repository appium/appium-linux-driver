import {DOMImplementation, XMLSerializer} from '@xmldom/xmldom';
import type {Document, Element} from '@xmldom/xmldom';

import type {NodeFields, NodeInfo} from './walker.js';

/** States that are exposed as `true`/`false` attributes for convenient XPath queries */
export const BOOLEAN_STATES = ['enabled', 'showing', 'visible', 'focused', 'selected', 'checked', 'editable'] as const;
const PROP_ATTRIBUTES: readonly string[] = ['name', 'description', 'accessibility-id'];
const STATE_ATTRIBUTES: readonly string[] = [...BOOLEAN_STATES, 'states'];

/**
 * Which node data a tree must be read with so that the given attributes of the XML document are present.
 *
 * @param attributes - Attribute names of the document, or 'all'
 * @returns The fields to pass to `walkTree`
 */
export function getFieldsForAttributes(attributes: ReadonlySet<string> | 'all'): NodeFields {
  const hasAnyAttribute = (names: readonly string[]) => attributes === 'all' || names.some((n) => attributes.has(n));
  return {
    props: hasAnyAttribute(PROP_ATTRIBUTES),
    states: hasAnyAttribute(STATE_ATTRIBUTES),
    interfaces: hasAnyAttribute(['interfaces']),
  };
}

/** Whether the object accepts input: toolkits differ in whether they set `enabled`, `sensitive` or both */
export const isEnabled = (states: readonly string[]): boolean =>
  states.includes('enabled') || states.includes('sensitive');

/** @returns Whether the named boolean state is on; GTK sets `sensitive` but not `enabled`, Qt sets both */
export const isStateOn = (states: readonly string[], state: string): boolean =>
  state === 'enabled' ? isEnabled(states) : states.includes(state);

/** @returns The role name that the user's spelling stands for */
export const resolveRoleName = (selector: string): string => LEGACY_ROLE_NAMES[selector] ?? selector;

/** XML tag for an AT-SPI role name. `push button` becomes `push_button`, as in KDE's selenium-webdriver-at-spi */
export function getRoleTag(role: string): string {
  return role.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^([^A-Za-z_])/, '_$1');
}

/** @returns Whether the role name is the one the user typed: spelled as a role name, a legacy name or an XML tag */
export const matchesRoleName = (roleName: string, selector: string): boolean =>
  roleName === resolveRoleName(selector) || getRoleTag(roleName) === getRoleTag(resolveRoleName(selector));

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
    const el = doc.createElement(getRoleTag(info.roleName));
    nodes.set(el, info);
    // Attributes of data that the walk skipped are left out, so they cannot show up as misleading empty values
    if (info.fields.props) {
      el.setAttribute('name', stripInvalidXmlChars(info.name));
    }
    el.setAttribute('role', info.roleName);
    if (info.fields.props) {
      el.setAttribute('description', stripInvalidXmlChars(info.description));
      el.setAttribute('accessibility-id', stripInvalidXmlChars(info.accessibleId));
    }
    if (info.fields.states) {
      for (const state of BOOLEAN_STATES) {
        el.setAttribute(state, String(isStateOn(info.states, state)));
      }
      el.setAttribute('states', info.states.join(' '));
    }
    if (info.fields.interfaces) {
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

/** @returns The node and its descendants in document order */
export function listNodes(tree: NodeInfo): NodeInfo[] {
  const nodes: NodeInfo[] = [];
  const add = (node: NodeInfo): void => {
    nodes.push(node);
    node.children.forEach(add);
  };
  add(tree);
  return nodes;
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

/** Drops characters that XML 1.0 cannot represent; apps may put anything into names */
const stripInvalidXmlChars = (value: string): string =>
  // oxlint-disable-next-line no-control-regex -- the point is to match control characters
  value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');

/**
 * Toolkits disagree on the strings they send (Qt/ATK: `push button`), so the legacy ATK spellings are accepted
 * wherever users type a role name.
 */
const LEGACY_ROLE_NAMES: Readonly<Record<string, string>> = {
  'push button': 'button',
  push_button: 'button',
};
