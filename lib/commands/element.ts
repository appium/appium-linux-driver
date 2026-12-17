import {errors} from 'appium/driver.js';

import {
  CoordType,
  clickViaAction,
  getExtents,
  getText as getAtspiText,
  grabFocus,
  isElementDisplayed,
  isElementEnabled,
  isElementSelected,
  isGoneError,
  readElementAttribute,
  readElementTagName,
  readElementText,
  setTextContents,
} from '../atspi/index.js';
import type {Rect} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';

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
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await readElementText(atspi.a11y, ref));
}

/**
 * @param elementId - The element to read
 * @returns Its tag name: the role name as used in the page source
 */
export async function getName(this: LinuxDriver, elementId: string): Promise<string> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await readElementTagName(atspi.a11y, ref));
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
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await readElementAttribute(atspi.a11y, ref, name));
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
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await isElementDisplayed(atspi.a11y, ref));
}

/**
 * @param elementId - The element to check
 * @returns Whether the element accepts input
 */
export async function elementEnabled(this: LinuxDriver, elementId: string): Promise<boolean> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await isElementEnabled(atspi.a11y, ref));
}

/**
 * @param elementId - The element to check
 * @returns Whether the element is selected or checked
 */
export async function elementSelected(this: LinuxDriver, elementId: string): Promise<boolean> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await isElementSelected(atspi.a11y, ref));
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
