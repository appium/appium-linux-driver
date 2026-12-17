import {getCurrentValue, getText, readNode} from './element-ops.js';
import type {AtspiTransport, ObjectRef} from './transport.js';
import {BOOLEAN_STATES, getRoleTag, isEnabled} from './tree.js';

/**
 * @param t - The AT-SPI bus transport
 * @param ref - The accessible object
 * @returns Its text, or its accessible name if it has no `Text` interface
 */
export async function readElementText(t: AtspiTransport, ref: ObjectRef): Promise<string> {
  const info = await readNode(t, ref);
  return info.interfaces.includes('Text') ? await getText(t, ref) : info.name;
}

/** @returns The tag of the object in the page source: its role name */
export async function readElementTagName(t: AtspiTransport, ref: ObjectRef): Promise<string> {
  return getRoleTag((await readNode(t, ref)).roleName);
}

/**
 * Reads an attribute of the page source, or any AT-SPI state name as `true`/`false`.
 *
 * @param t - The AT-SPI bus transport
 * @param ref - The accessible object
 * @param name - Attribute name, see docs/reference/element-attributes.md
 * @returns The value, or null if the attribute does not apply to the object
 */
export async function readElementAttribute(t: AtspiTransport, ref: ObjectRef, name: string): Promise<string | null> {
  const info = await readNode(t, ref);
  switch (name) {
    case 'name':
      return info.name;
    case 'description':
      return info.description;
    case 'role':
      return info.roleName;
    case 'id':
    case 'accessibility-id':
      return info.accessibleId;
    case 'states':
      return info.states.join(' ');
    case 'interfaces':
      return info.interfaces.join(' ');
    case 'text':
      return info.interfaces.includes('Text') ? await getText(t, ref) : null;
    case 'value':
      return info.interfaces.includes('Value') ? String(await getCurrentValue(t, ref)) : null;
    case 'enabled':
      return String(isEnabled(info.states));
    default:
      // Boolean state shortcuts (showing, visible, focused, ...), or any other state name
      return info.states.includes(name) ? 'true' : isBooleanState(name) ? 'false' : null;
  }
}

/** @returns Whether the object is both showing and visible */
export async function isElementDisplayed(t: AtspiTransport, ref: ObjectRef): Promise<boolean> {
  const {states} = await readNode(t, ref);
  return states.includes('showing') && states.includes('visible');
}

/** @returns Whether the object accepts input */
export async function isElementEnabled(t: AtspiTransport, ref: ObjectRef): Promise<boolean> {
  return isEnabled((await readNode(t, ref)).states);
}

/** @returns Whether the object is selected or checked */
export async function isElementSelected(t: AtspiTransport, ref: ObjectRef): Promise<boolean> {
  const {states} = await readNode(t, ref);
  return states.includes('selected') || states.includes('checked');
}

/** `enabled` is derived from two states, so it is handled on its own */
const isBooleanState = (name: string): boolean =>
  name !== 'enabled' && (BOOLEAN_STATES as readonly string[]).includes(name);
