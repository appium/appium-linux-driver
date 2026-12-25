import {XMLSerializer} from '@xmldom/xmldom';
import type {Document, Element} from '@xmldom/xmldom';

import type {XmlNode} from '../locators/index.js';
import type {NodeFields, NodeInfo, PropertyName} from './walker.js';

/** States that are exposed as `true`/`false` attributes for convenient XPath queries */
export const BOOLEAN_STATES = ['enabled', 'showing', 'visible', 'focused', 'selected', 'checked', 'editable'] as const;
const PROPERTY_ATTRIBUTES: Readonly<Record<string, PropertyName>> = {
  name: 'Name',
  description: 'Description',
  'accessibility-id': 'AccessibleId',
};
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
    props: Object.entries(PROPERTY_ATTRIBUTES)
      .filter(([attribute]) => hasAnyAttribute([attribute]))
      .map(([, property]) => property),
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

/** @returns The XML form of an accessibility tree; see docs/reference/element-attributes.md */
export function buildXmlNode(info: NodeInfo): XmlNode {
  const {fields, states} = info;
  // Attributes of data that the walk skipped are left out, so they cannot show up as misleading empty values
  const attributes: Record<string, string> = {
    ...(fields.props.includes('Name') && {name: info.name}),
    role: info.roleName,
    ...(fields.props.includes('Description') && {description: info.description}),
    ...(fields.props.includes('AccessibleId') && {'accessibility-id': info.accessibleId}),
    ...(fields.states && {
      ...Object.fromEntries(BOOLEAN_STATES.map((state) => [state, String(isStateOn(states, state))])),
      states: states.join(' '),
    }),
    ...(fields.interfaces && {interfaces: info.interfaces.join(' ')}),
  };
  return {tag: getRoleTag(info.roleName), attributes, children: info.children.map(buildXmlNode)};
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

/**
 * Toolkits disagree on the strings they send (Qt/ATK: `push button`), so the legacy ATK spellings are accepted
 * wherever users type a role name.
 */
const LEGACY_ROLE_NAMES: Readonly<Record<string, string>> = {
  'push button': 'button',
  push_button: 'button',
};
