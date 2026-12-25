import {getCurrentValue, getText} from './element-ops.js';
import {getRoleName} from './roles.js';
import type {AtspiTransport, ObjectRef} from './transport.js';
import {BOOLEAN_STATES, getRoleTag, isEnabled} from './tree.js';
import {readDetails, readRole} from './walker.js';
import type {NodeDetails, NodeFields, PropertyName} from './walker.js';

/**
 * @param t - The AT-SPI bus transport
 * @param ref - The accessible object
 * @returns Its text, or its accessible name if it has no `Text` interface
 */
export async function readElementText(t: AtspiTransport, ref: ObjectRef): Promise<string> {
  const interfaces = await readInterfaces(t, ref);
  return interfaces.includes('Text') ? await getText(t, ref) : (await readProperty(t, ref, 'Name')).name;
}

/** @returns The tag of the object in the page source: its role name */
export async function readElementTagName(t: AtspiTransport, ref: ObjectRef): Promise<string> {
  return getRoleTag(await readRoleName(t, ref));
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
  switch (name) {
    case 'name':
      return (await readProperty(t, ref, 'Name')).name;
    case 'description':
      return (await readProperty(t, ref, 'Description')).description;
    case 'role':
      return await readRoleName(t, ref);
    case 'id':
    case 'accessibility-id':
      return (await readProperty(t, ref, 'AccessibleId')).accessibleId;
    case 'interfaces':
      return (await readInterfaces(t, ref)).join(' ');
    case 'text':
      return (await readInterfaces(t, ref)).includes('Text') ? await getText(t, ref) : null;
    case 'value':
      return (await readInterfaces(t, ref)).includes('Value') ? String(await getCurrentValue(t, ref)) : null;
  }
  const states = await readStates(t, ref);
  switch (name) {
    case 'states':
      return states.join(' ');
    case 'enabled':
      return String(isEnabled(states));
    default:
      // Boolean state shortcuts (showing, visible, focused, ...), or any other state name
      if (states.includes(name)) {
        return 'true';
      }
      return isBooleanState(name) ? 'false' : null;
  }
}

/** @returns Whether the object is both showing and visible */
export async function isElementDisplayed(t: AtspiTransport, ref: ObjectRef): Promise<boolean> {
  const states = await readStates(t, ref);
  return states.includes('showing') && states.includes('visible');
}

/** @returns Whether the object accepts input */
export async function isElementEnabled(t: AtspiTransport, ref: ObjectRef): Promise<boolean> {
  return isEnabled(await readStates(t, ref));
}

/** @returns Whether the object is selected or checked */
export async function isElementSelected(t: AtspiTransport, ref: ObjectRef): Promise<boolean> {
  const states = await readStates(t, ref);
  return states.includes('selected') || states.includes('checked');
}

/** Nothing but what a caller asks for */
const NO_FIELDS: NodeFields = {props: [], states: false, interfaces: false};

const readRoleName = async (t: AtspiTransport, ref: ObjectRef): Promise<string> => getRoleName(await readRole(t, ref));

const readProperty = async (t: AtspiTransport, ref: ObjectRef, name: PropertyName): Promise<NodeDetails> =>
  await readDetails(t, ref, {...NO_FIELDS, props: [name], verifiesObject: true});

const readStates = async (t: AtspiTransport, ref: ObjectRef): Promise<string[]> =>
  (await readDetails(t, ref, {...NO_FIELDS, states: true})).states;

const readInterfaces = async (t: AtspiTransport, ref: ObjectRef): Promise<string[]> =>
  (await readDetails(t, ref, {...NO_FIELDS, interfaces: true})).interfaces;

/** `enabled` is derived from two states, so it is handled on its own */
const isBooleanState = (name: string): boolean =>
  name !== 'enabled' && (BOOLEAN_STATES as readonly string[]).includes(name);
