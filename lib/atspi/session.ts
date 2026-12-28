import {XPathRunner} from '../locators/index.js';
import {findApplication, listApplications, waitForApplication, waitForStableTree} from './app.js';
import type {AppInfo} from './app.js';
import {
  isElementDisplayed,
  isElementEnabled,
  isElementSelected,
  readElementAttribute,
  readElementTagName,
  readElementText,
} from './attributes.js';
import {clickViaAction, getCharacterCount, getExtents, getText, grabFocus, setTextContents} from './element-ops.js';
import type {ClickResult, Rect} from './element-ops.js';
import {prepareLookup, readPageSource} from './lookup.js';
import type {LookupOptions, LookupScope} from './lookup.js';
import {getRoleName} from './roles.js';
import {connectAtspi, enableAccessibility} from './transport.js';
import type {AtspiTransport, ObjectRef} from './transport.js';
import {readRole} from './walker.js';
import {findWindowOf, hasKeyboardFocus, listWindows} from './windows.js';
import type {WindowInfo} from './windows.js';

/**
 * A connection to the accessibility bus and the operations on it. The bus itself stays inside: callers hold
 * the session and the opaque references to accessible objects, and never see how they are talked to.
 */
export class AtspiSession {
  private readonly xpath = new XPathRunner();

  /**
   * @param a11y - Calls on the AT-SPI bus
   * @param session - Calls on the session bus
   */
  constructor(
    private readonly a11y: AtspiTransport,
    private readonly session: AtspiTransport,
  ) {}

  /**
   * @param timeoutMs - How long a call may take before it fails
   * @throws {Error} If the session bus or the AT-SPI bus cannot be reached
   */
  static async connect(timeoutMs?: number): Promise<AtspiSession> {
    const {a11y, session} = await connectAtspi(timeoutMs);
    return new AtspiSession(a11y, session);
  }

  /** Closes the connections; the session cannot be used afterwards */
  close(): void {
    this.xpath.close();
    this.a11y.close();
    this.session.close();
  }

  /** Asks the desktop to publish accessibility trees, which toolkits do not do by default */
  async enableAccessibility(): Promise<void> {
    await enableAccessibility(this.session);
  }

  /** @returns Applications that are registered with the AT-SPI registry */
  async listApplications(): Promise<AppInfo[]> {
    return await listApplications(this.a11y);
  }

  /** @returns The first registered application that `matches`, or null */
  async findApplication(matches: (app: AppInfo) => Promise<boolean>): Promise<AppInfo | null> {
    return await findApplication(this.a11y, matches);
  }

  /** Waits until an application owned by `pid` (or one of its child processes) shows up on the bus */
  async waitForApplication(pid: number, timeoutMs: number): Promise<AppInfo> {
    return await waitForApplication(this.a11y, pid, timeoutMs);
  }

  /** Waits until the tree of the application stops growing; @returns The final number of nodes */
  async waitForStableTree(appRef: ObjectRef, timeoutMs: number): Promise<number> {
    return await waitForStableTree(this.a11y, appRef, timeoutMs);
  }

  /** @see prepareLookup */
  prepareLookup(
    strategy: string,
    selector: string,
    options: LookupOptions = {},
  ): (scope: LookupScope) => Promise<ObjectRef[]> {
    return prepareLookup(this.a11y, this.xpath, strategy, selector, options);
  }

  /** @see readPageSource */
  async readPageSource(scope: Omit<LookupScope, 'context'>, onWarning?: (message: string) => void): Promise<string> {
    return await readPageSource(this.a11y, scope, onWarning);
  }

  /** @returns The windows of the application, in the order the toolkit reports them */
  async listWindows(appRef: ObjectRef): Promise<WindowInfo[]> {
    return await listWindows(this.a11y, appRef);
  }

  /** @returns The window that contains the object, or null if it is in a menu or another transient top-level object */
  async findWindowOf(appRef: ObjectRef, ref: ObjectRef): Promise<WindowInfo | null> {
    return await findWindowOf(this.a11y, appRef, ref);
  }

  /** @returns The bounds of the element, in the coordinate space given by `CoordType` (the window by default) */
  async getExtents(ref: ObjectRef, coordType?: number): Promise<Rect> {
    return await getExtents(this.a11y, ref, coordType);
  }

  /** @returns The click-like action that was run, or null if the element has none */
  async clickViaAction(ref: ObjectRef): Promise<ClickResult | null> {
    return await clickViaAction(this.a11y, ref);
  }

  /** @returns The prefix safe to write back when appending, or null if the helper must type instead */
  async readAppendableText(ref: ObjectRef): Promise<string | null> {
    const count = await getCharacterCount(this.a11y, ref);
    if (count === 0) {
      return '';
    }
    if (getRoleName(await readRole(this.a11y, ref)) === 'password text') {
      return null;
    }
    const value = await this.getText(ref, count);
    // GTK also exposes masked entries as text and list items. Cover its default masks and fallback.
    return value.length < count || /^([●•✱✺*])\1*$/u.test(value) ? null : value;
  }

  /** @returns The whole text of an element that implements the `Text` interface */
  async getText(ref: ObjectRef, count?: number): Promise<string> {
    return await getText(this.a11y, ref, count);
  }

  /** @returns Whether the element accepted the new text */
  async setTextContents(ref: ObjectRef, text: string): Promise<boolean> {
    return await setTextContents(this.a11y, ref, text);
  }

  /** @returns Whether the element took the keyboard focus */
  async grabFocus(ref: ObjectRef): Promise<boolean> {
    return await grabFocus(this.a11y, ref);
  }

  /** @returns Whether the element already has keyboard focus in its active window */
  async hasKeyboardFocus(appRef: ObjectRef, ref: ObjectRef): Promise<boolean> {
    return await hasKeyboardFocus(this.a11y, appRef, ref);
  }

  /** @returns The text of the element, or its accessible name if it has no `Text` interface */
  async readElementText(ref: ObjectRef): Promise<string> {
    return await readElementText(this.a11y, ref);
  }

  /** @returns The tag of the element in the page source: its role name */
  async readElementTagName(ref: ObjectRef): Promise<string> {
    return await readElementTagName(this.a11y, ref);
  }

  /** @returns The value of the attribute of the page source (or state) of the element, null if it does not apply */
  async readElementAttribute(ref: ObjectRef, name: string): Promise<string | null> {
    return await readElementAttribute(this.a11y, ref, name);
  }

  /** @returns Whether the element is both showing and visible */
  async isElementDisplayed(ref: ObjectRef): Promise<boolean> {
    return await isElementDisplayed(this.a11y, ref);
  }

  /** @returns Whether the element accepts input */
  async isElementEnabled(ref: ObjectRef): Promise<boolean> {
    return await isElementEnabled(this.a11y, ref);
  }

  /** @returns Whether the element is selected or checked */
  async isElementSelected(ref: ObjectRef): Promise<boolean> {
    return await isElementSelected(this.a11y, ref);
  }
}
