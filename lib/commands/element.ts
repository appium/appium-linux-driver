import type {Element} from '@appium/types';
import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';

import {CoordType, isGoneError} from '../atspi/index.js';
import type {Rect} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';
import {containsSpecialKeys} from '../helper/index.js';

const FOCUSED_XPATH =
  "//*[@focused='true' and not(.//*[@focused='true']) and (@role != 'table cell' or ancestor::*[@focused='true'])]";

declare module '../driver.js' {
  interface LinuxDriver {
    active(): Promise<Element>;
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
 * Looks in the current window, or in the whole application when `appium:searchAllWindows` is set. Only the innermost
 * focused elements count, and a table cell does only if its table is focused too: Qt marks the current cell focused
 * even when the focus is elsewhere. With several candidates, the first one in the active window wins, else the first.
 *
 * @returns The element that has the keyboard focus
 * @throws {errors.NoSuchElementError} If nothing is focused
 */
export async function active(this: LinuxDriver): Promise<Element> {
  const {atspi, appRef} = this.requireApp();
  const lookUp = atspi.prepareLookup('xpath', FOCUSED_XPATH);
  const candidates = await this.withSearchWindow(async (window) => await lookUp({appRef, window}));
  if (candidates.length === 0) {
    throw new errors.NoSuchElementError('No element has the keyboard focus');
  }
  let focused = candidates[0];
  if (candidates.length > 1) {
    focused = await runGuarded(async () => {
      for (const candidate of candidates) {
        if ((await atspi.findWindowOf(appRef, candidate))?.active) {
          return candidate;
        }
      }
      return candidates[0];
    });
  }
  return util.wrapElement(this.elements.register(focused));
}

/**
 * Runs the click-like AT-SPI action of the element, then waits `clickSettleDelay` ms.
 *
 * @param elementId - The element to click
 * @throws {errors.NotImplementedError} If the element exposes no action that clicks it. Use a pointer action instead
 * @throws {errors.InvalidElementStateError} If the application reports that the action failed
 */
export async function click(this: LinuxDriver, elementId: string): Promise<void> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  const result = await runGuarded(async () => await atspi.clickViaAction(ref));
  if (result === null) {
    throw new errors.NotImplementedError(
      `The element exposes no AT-SPI action that clicks it. Click it with a W3C pointer action instead, which needs the native helper.`,
    );
  }
  if (!result.succeeded) {
    // Not `element not interactable`: WebdriverIO replaces that one with a failure of its own
    throw new errors.InvalidElementStateError(
      `The application reports that the AT-SPI action '${result.action}' failed, as it may for a disabled element`,
    );
  }
  const settleMs = (this.opts.clickSettleDelay as number | undefined) ?? 0;
  if (settleMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  }
}

/**
 * Appends text to an editable element, as the W3C Send Keys command does. The text is set through AT-SPI; when the
 * element refuses that, or the text holds special keys such as Enter, it is typed through the native helper.
 *
 * @param text - The text to type, which may hold W3C special keys
 * @param elementId - The element to update
 * @throws {errors.UnsupportedOperationError} If the element refuses AT-SPI text updates and the helper cannot type
 */
export async function setValue(this: LinuxDriver, text: string, elementId: string): Promise<void> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  const typeAtEnd = async () => await this.helper.appendText(text);
  if (containsSpecialKeys(text)) {
    await focusAndType(this, elementId, typeAtEnd);
    return;
  }
  const current = await runGuarded(async () => await atspi.getText(ref).catch(rethrowIfGone(() => '')));
  await replaceText(this, elementId, current + text, typeAtEnd);
}

/**
 * Empties an editable element, through the native helper if the element refuses AT-SPI text updates.
 *
 * @param elementId - The element to clear
 * @throws {errors.UnsupportedOperationError} If the element refuses AT-SPI text updates and the helper cannot type
 */
export async function clear(this: LinuxDriver, elementId: string): Promise<void> {
  await replaceText(this, elementId, '', async () => await this.helper.clearFocused());
}

/**
 * @param elementId - The element to read
 * @returns Its text, or its accessible name if it has no `Text` interface
 */
export async function getText(this: LinuxDriver, elementId: string): Promise<string> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await atspi.readElementText(ref));
}

/**
 * @param elementId - The element to read
 * @returns Its tag name: the role name as used in the page source
 */
export async function getName(this: LinuxDriver, elementId: string): Promise<string> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await atspi.readElementTagName(ref));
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
  return await runGuarded(async () => await atspi.readElementAttribute(ref, name));
}

/**
 * Coordinates are relative to the window: AT-SPI has no usable global coordinates under Wayland.
 *
 * @param elementId - The element to measure
 */
export async function getElementRect(this: LinuxDriver, elementId: string): Promise<Rect> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await atspi.getExtents(ref, CoordType.Window));
}

/**
 * @param elementId - The element to check
 * @returns Whether the element is both showing and visible
 */
export async function elementDisplayed(this: LinuxDriver, elementId: string): Promise<boolean> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await atspi.isElementDisplayed(ref));
}

/**
 * @param elementId - The element to check
 * @returns Whether the element accepts input
 */
export async function elementEnabled(this: LinuxDriver, elementId: string): Promise<boolean> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await atspi.isElementEnabled(ref));
}

/**
 * @param elementId - The element to check
 * @returns Whether the element is selected or checked
 */
export async function elementSelected(this: LinuxDriver, elementId: string): Promise<boolean> {
  const {atspi} = this.requireApp();
  const ref = this.elements.resolve(elementId);
  return await runGuarded(async () => await atspi.isElementSelected(ref));
}

async function replaceText(
  driver: LinuxDriver,
  elementId: string,
  text: string,
  typeInstead: () => Promise<void>,
): Promise<void> {
  const {atspi} = driver.requireApp();
  const ref = driver.elements.resolve(elementId);
  let focused = false;
  const ok = await runGuarded(async () => {
    focused = await atspi.grabFocus(ref).catch(rethrowIfGone(() => false));
    return await atspi.setTextContents(ref, text).catch(rethrowIfGone(() => false));
  });
  if (!ok) {
    await typeWithHelper(focused, typeInstead);
  }
}

/** Focuses the element and types without trying AT-SPI first */
async function focusAndType(driver: LinuxDriver, elementId: string, type: () => Promise<void>): Promise<void> {
  const {atspi} = driver.requireApp();
  const ref = driver.elements.resolve(elementId);
  const focused = await runGuarded(async () => await atspi.grabFocus(ref).catch(rethrowIfGone(() => false)));
  await typeWithHelper(focused, type);
}

/** Types into the focused element; without the focus the keys would go to another window */
async function typeWithHelper(focused: boolean, type: () => Promise<void>): Promise<void> {
  if (!focused) {
    throw new errors.ElementNotInteractableError(
      'The element refuses AT-SPI text updates and cannot take the keyboard focus, so typing would reach another element',
    );
  }
  try {
    await type();
  } catch (e) {
    if (e instanceof errors.UnsupportedOperationError) {
      throw new errors.UnsupportedOperationError(
        `The element refuses AT-SPI text updates (typical for Chromium/Electron) and the native helper cannot type ` +
          `instead: ${e.message}`,
      );
    }
    throw e;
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
