import {errors} from 'appium/driver.js';

import {
  CoordType,
  clickViaAction,
  getCurrentValue,
  getExtents,
  getText as getAtspiText,
  grabFocus,
  isGoneError,
  readNode,
  setTextContents,
  isEnabled,
} from '../atspi/index.js';
import type {Rect, ObjectRef, NodeInfo} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';
import {getRoleTag} from '../locators/index.js';

declare module '../driver.js' {
  interface LinuxDriver {
    click(elementId: string): Promise<void>;
    clear(elementId: string): Promise<void>;
    setValue(text: string, elementId: string): Promise<void>;
    getText(elementId: string): Promise<string>;
    getName(elementId: string): Promise<string>;
    getAttribute(name: string, elementId: string): Promise<string | null>;
    getElementRect(elementId: string): Promise<Rect>;
    elementDisplayed(elementId: string): Promise<boolean>;
    elementEnabled(elementId: string): Promise<boolean>;
    elementSelected(elementId: string): Promise<boolean>;
  }
}

const BOOLEAN_ATTRIBUTES = ['showing', 'visible', 'focused', 'selected', 'checked', 'editable'];

/**
 * Runs the click-like AT-SPI action of the element, then waits `clickSettleDelay` ms.
 *
 * @param elementId - The element to click
 * @throws {errors.NotImplementedError} If the element exposes no action (needs the native input helper)
 */
export async function click(this: LinuxDriver, elementId: string): Promise<void> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  const done = await runGuarded(async () => await clickViaAction(atspi.a11y, ref));
  const settleMs = (this.opts.clickSettleDelay as number | undefined) ?? 0;
  if (done !== null && settleMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  }
  if (done === null) {
    throw new errors.NotImplementedError(
      `The element exposes no AT-SPI action. Pointer clicks need the native input helper, which is not available yet.`,
    );
  }
}

/**
 * Appends text to an editable element, as the W3C Send Keys command does.
 *
 * @param text - The text to type
 * @param elementId - The element to update
 * @throws {errors.NotImplementedError} If the element refuses AT-SPI text updates (needs the native input helper)
 */
export async function setValue(this: LinuxDriver, text: string, elementId: string): Promise<void> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  const current = await runGuarded(async () => await getAtspiText(atspi.a11y, ref).catch(rethrowIfGone(() => '')));
  await replaceText(this, elementId, current + text);
}

/**
 * Empties an editable element.
 *
 * @param elementId - The element to clear
 * @throws {errors.NotImplementedError} If the element refuses AT-SPI text updates (needs the native input helper)
 */
export async function clear(this: LinuxDriver, elementId: string): Promise<void> {
  await replaceText(this, elementId, '');
}

/**
 * @param elementId - The element to read
 * @returns Its text, or its accessible name if it has no `Text` interface
 */
export async function getText(this: LinuxDriver, elementId: string): Promise<string> {
  const {atspi} = this.requireApp();
  const {ref, info} = await load(this, elementId);
  if (info.interfaces.includes('Text')) {
    return await runGuarded(async () => await getAtspiText(atspi.a11y, ref));
  }
  return info.name;
}

/**
 * @param elementId - The element to read
 * @returns Its tag name: the role name as used in the page source
 */
export async function getName(this: LinuxDriver, elementId: string): Promise<string> {
  return getRoleTag((await load(this, elementId)).info.roleName);
}

/**
 * Reads an attribute of the page source, or any AT-SPI state name as `true`/`false`.
 *
 * @param name - Attribute name, see docs/reference/element-attributes.md
 * @param elementId - The element to read
 * @returns The value, or null if the attribute does not apply to the element
 */
export async function getAttribute(this: LinuxDriver, name: string, elementId: string): Promise<string | null> {
  const {atspi} = this.requireApp();
  const {ref, info} = await load(this, elementId);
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
      return info.interfaces.includes('Text')
        ? await runGuarded(async () => await getAtspiText(atspi.a11y, ref))
        : null;
    case 'value':
      return info.interfaces.includes('Value')
        ? String(await runGuarded(async () => await getCurrentValue(atspi.a11y, ref)))
        : null;
    case 'enabled':
      return String(isEnabled(info.states));
    default:
      // Boolean state shortcuts: showing, visible, focused, selected, checked, editable, or any other state name
      return info.states.includes(name) ? 'true' : BOOLEAN_ATTRIBUTES.includes(name) ? 'false' : null;
  }
}

/**
 * Coordinates are relative to the window: AT-SPI has no usable global coordinates under Wayland.
 *
 * @param elementId - The element to measure
 */
export async function getElementRect(this: LinuxDriver, elementId: string): Promise<Rect> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await getExtents(atspi.a11y, ref, CoordType.Window));
}

/**
 * @param elementId - The element to check
 * @returns Whether the element is both showing and visible
 */
export async function elementDisplayed(this: LinuxDriver, elementId: string): Promise<boolean> {
  const {states} = (await load(this, elementId)).info;
  return states.includes('showing') && states.includes('visible');
}

/**
 * @param elementId - The element to check
 * @returns Whether the element accepts input
 */
export async function elementEnabled(this: LinuxDriver, elementId: string): Promise<boolean> {
  const {states} = (await load(this, elementId)).info;
  return isEnabled(states);
}

/**
 * @param elementId - The element to check
 * @returns Whether the element is selected or checked
 */
export async function elementSelected(this: LinuxDriver, elementId: string): Promise<boolean> {
  const {states} = (await load(this, elementId)).info;
  return states.includes('selected') || states.includes('checked');
}

async function replaceText(driver: LinuxDriver, elementId: string, text: string): Promise<void> {
  const {atspi} = driver.requireApp();
  const ref = driver.elements.resolve(elementId);
  const ok = await runGuarded(async () => {
    await grabFocus(atspi.a11y, ref).catch(rethrowIfGone(() => false));
    return await setTextContents(atspi.a11y, ref, text).catch(rethrowIfGone(() => false));
  });
  if (!ok) {
    throw new errors.NotImplementedError(
      `The element refuses AT-SPI text updates (typical for Chromium/Electron). Typing needs the native input helper, ` +
        `which is not available yet.`,
    );
  }
}

/** For `.catch()`: lets "the object is gone" through, so `runGuarded` can report it, and uses the fallback otherwise */
function rethrowIfGone<T>(fallback: () => T): (e: unknown) => T {
  return (e) => {
    if (isGoneError(e)) {
      throw e;
    }
    return fallback();
  };
}

/** Runs the operation, turning "the object is gone" D-Bus failures into the W3C stale element error */
async function runGuarded<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (e) {
    if (isGoneError(e)) {
      throw new errors.StaleElementReferenceError('The element no longer exists');
    }
    throw e;
  }
}

async function load(driver: LinuxDriver, elementId: string): Promise<{ref: ObjectRef; info: NodeInfo}> {
  const {atspi} = driver.requireApp();
  const ref = driver.elements.resolve(elementId);
  return await runGuarded(async () => ({ref, info: await readNode(atspi.a11y, ref)}));
}
