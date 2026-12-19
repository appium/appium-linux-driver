import {errors} from 'appium/driver.js';

import type {LinuxDriver} from '../driver.js';

declare module '../driver.js' {
  interface LinuxDriver {
    getCurrentContext(): Promise<string>;
    getContexts(): Promise<string[]>;
    setContext(name?: string | null): Promise<void>;
    linuxGetContexts(waitForWebviewMs?: number): Promise<{id: string; [key: string]: unknown}[]>;
  }
}

/** @returns The name of the current context: `NATIVE_APP` or `WEBVIEW_<id>` */
export async function getCurrentContext(this: LinuxDriver): Promise<string> {
  return this.webviews.contextName;
}

/** @returns `NATIVE_APP` followed by one `WEBVIEW_<id>` entry per page that the application under test exposes */
export async function getContexts(this: LinuxDriver): Promise<string[]> {
  return await this.webviews.listContexts();
}

/**
 * Switches the context. `NATIVE_APP` (or an empty name) goes back to AT-SPI, `WEBVIEW_<id>` starts a Chromedriver
 * attached to the given page and hands the commands over to it.
 *
 * @param name - The context name
 * @throws {errors.InvalidArgumentError} If web views are not enabled, or the web view does not exist or cannot be driven
 * @throws {Error} If Chromedriver cannot start or attach; the current context stays then
 */
export async function setContext(this: LinuxDriver, name?: string | null): Promise<void> {
  await this.webviews.switchTo(name);
}

/**
 * `linux: getContexts`: the same as `getContexts`, with the details of each web view.
 *
 * @param waitForWebviewMs - How long to wait for at least one web view to appear
 * @throws {errors.InvalidArgumentError} If web views are not enabled, or the time is not a non-negative number
 */
export async function linuxGetContexts(
  this: LinuxDriver,
  waitForWebviewMs = 0,
): Promise<{id: string; [key: string]: unknown}[]> {
  const waitMs = Number(waitForWebviewMs);
  if (!Number.isFinite(waitMs) || waitMs < 0) {
    throw new errors.InvalidArgumentError(`'waitForWebviewMs' must be a non-negative number`);
  }
  return await this.webviews.describeContexts(waitMs);
}
