import path from 'node:path';

import type {AppiumLogger, TimeoutValue} from '@appium/types';
import {Chromedriver} from 'appium-chromedriver';
import type {ChromedriverOpts} from 'appium-chromedriver';
import {errors} from 'appium/driver.js';

import type {LinuxDriver} from '../driver.js';
import {getModuleRoot} from '../utils/index.js';
import {CDP_HOST} from './webview-launch.js';

/** A debuggable target reported by the CDP `/json/list` endpoint */
export interface CdpPage {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
  [key: string]: unknown;
}

/** The output of the CDP `/json/version` endpoint */
export interface CdpVersionInfo {
  Browser: string;
  [key: string]: unknown;
}

/** The browser that an app exposes on its debugging port, and the pages it has */
export interface WebViewDetails {
  port: number;
  info?: CdpVersionInfo;
  pages: CdpPage[];
}

declare module '../driver.js' {
  interface LinuxDriver {
    getCurrentContext(): Promise<string>;
    getContexts(): Promise<string[]>;
    setContext(name?: string | null): Promise<void>;
    linuxGetContexts(waitForWebviewMs?: number): Promise<{id: string; [key: string]: unknown}[]>;
  }
}

export const NATIVE_APP = 'NATIVE_APP';
export const WEBVIEW_PREFIX = 'WEBVIEW_';
const CHROMEDRIVER_AUTODOWNLOAD_FEATURE = 'chromedriver_autodownload';
const CHROMEDRIVER_ANY_EXECUTABLE_FEATURE = 'chromedriver_allow_any_executable';
const CDP_REQUEST_TIMEOUT_MS = 10_000;
const WEBVIEW_POLL_INTERVAL_MS = 500;

/** @returns The name of the current context: `NATIVE_APP` or `WEBVIEW_<id>` */
export async function getCurrentContext(this: LinuxDriver): Promise<string> {
  return this.currentContext ?? NATIVE_APP;
}

/** @returns `NATIVE_APP` followed by one `WEBVIEW_<id>` entry per page that the application under test exposes */
export async function getContexts(this: LinuxDriver): Promise<string[]> {
  if (!isWebviewEnabled(this)) {
    return [NATIVE_APP];
  }
  const {pages} = await getWebViewDetails(this);
  return [NATIVE_APP, ...pages.map((page) => `${WEBVIEW_PREFIX}${page.id}`)];
}

/**
 * Switches the context. `NATIVE_APP` (or an empty name) goes back to AT-SPI, `WEBVIEW_<id>` starts a Chromedriver
 * attached to the given page and hands the commands over to it.
 *
 * @param name - The context name
 * @throws {errors.InvalidArgumentError} If web views are not enabled, or the web view does not exist or cannot be driven
 */
export async function setContext(this: LinuxDriver, name?: string | null): Promise<void> {
  if (!name || name === NATIVE_APP) {
    await this.stopChromedriver();
    return;
  }

  assertWebviewEnabled(this);
  const pageId = name.startsWith(WEBVIEW_PREFIX) ? name.slice(WEBVIEW_PREFIX.length) : name;
  const details = await getWebViewDetails(this);
  const page = details.pages.find((p) => p.id === pageId);
  if (!page) {
    throw new errors.InvalidArgumentError(`Web view not found: ${name}`);
  }
  if (/\bEdg\//.test(details.info?.Browser ?? '')) {
    throw new errors.InvalidArgumentError('Microsoft Edge web views are not supported');
  }
  const debuggerAddress = (page.webSocketDebuggerUrl ?? '').replace(/^wss?:\/\//, '').split('/')[0];
  if (!debuggerAddress) {
    throw new errors.InvalidArgumentError(`Web view '${name}' does not expose a debugger address`);
  }

  // Only one Chromedriver may be alive at a time, so a webview-to-webview switch replaces it
  await this.stopChromedriver();

  const cd = new Chromedriver(getChromedriverOpts.call(this, details));
  cd.on(Chromedriver.EVENT_CHANGED, (msg: {state: string}) => {
    // An unexpected exit must not leave the proxy pointing at a dead process
    if (msg.state === Chromedriver.STATE_STOPPED && this.chromedriver === cd) {
      this.log.warn('Chromedriver has stopped unexpectedly. Switching back to the native context');
      this.resetWebviewState();
    }
  });

  try {
    await cd.start({'goog:chromeOptions': {debuggerAddress}});
    await switchToPage(cd, page.id);
    // Timeouts belong to the session, but a new Chromedriver session starts with its defaults
    await cd.jwproxy.command('/timeouts', 'POST', getSessionTimeouts.call(this));
  } catch (e) {
    try {
      await cd.stop();
    } catch {}
    throw e;
  }
  this.chromedriver = cd;
  this.currentContext = `${WEBVIEW_PREFIX}${page.id}`;
}

/** @returns The session timeouts, including explicit `null` (no timeout), to apply to a new Chromedriver session */
export function getSessionTimeouts(this: LinuxDriver): {
  implicit: TimeoutValue;
  pageLoad: TimeoutValue;
  script: TimeoutValue;
} {
  return {implicit: this.implicitWaitMs, pageLoad: this.pageLoadTimeoutMs, script: this.scriptTimeoutMs};
}

/**
 * Chromedriver attaches to the browser, so the requested page must be selected explicitly.
 *
 * @param cd - Started Chromedriver
 * @param pageId - The CDP target id of the page
 * @throws {errors.NoSuchWindowError} If Chromedriver does not see the page
 */
export async function switchToPage(cd: Pick<Chromedriver, 'jwproxy'>, pageId: string): Promise<void> {
  const handles: string[] = await cd.jwproxy.command('/window/handles', 'GET');
  const handle = handles.find((h) => h === pageId || h === `CDwindow-${pageId}`);
  if (!handle) {
    throw new errors.NoSuchWindowError(`Chromedriver does not see the web view '${pageId}'`);
  }
  await cd.jwproxy.command('/window', 'POST', {handle});
}

/**
 * @param details - The web view details
 * @returns Chromedriver options. The download is only enabled by the `chromedriver_autodownload` feature, and an
 *   executable that is not a known Chromedriver build is only run with `chromedriver_allow_any_executable`.
 */
export function getChromedriverOpts(this: LinuxDriver, details: WebViewDetails): ChromedriverOpts {
  const {chromedriverExecutable, chromedriverExecutableDir} = this.opts;
  return {
    details: details.info ? {info: {Browser: details.info.Browser}} : undefined,
    ...(chromedriverExecutable ? {executable: chromedriverExecutable} : {}),
    // Any explicit dir makes Chromedriver select a version matching the app instead of a fixed default
    executableDir: chromedriverExecutableDir ?? path.join(getModuleRoot(), 'chromedriver'),
    isAutodownloadEnabled: this.isFeatureEnabled(CHROMEDRIVER_AUTODOWNLOAD_FEATURE),
    allowUnverifiedExecutable: this.isFeatureEnabled(CHROMEDRIVER_ANY_EXECUTABLE_FEATURE),
    ...(this.basePath ? {reqBasePath: this.basePath} : {}),
  };
}

/**
 * `linux: getContexts`: the same as `getContexts`, with the details of each web view.
 *
 * @param waitForWebviewMs - How long to wait for at least one web view to appear
 * @throws {errors.InvalidArgumentError} If web views are not enabled
 */
export async function linuxGetContexts(
  this: LinuxDriver,
  waitForWebviewMs = 0,
): Promise<{id: string; [key: string]: unknown}[]> {
  assertWebviewEnabled(this);
  const deadline = Date.now() + waitForWebviewMs;
  let details = await getWebViewDetails(this);
  while (!details.pages.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, WEBVIEW_POLL_INTERVAL_MS));
    details = await getWebViewDetails(this);
  }
  return [{id: NATIVE_APP}, ...details.pages.map((page) => ({...page, id: `${WEBVIEW_PREFIX}${page.id}`}))];
}

function isWebviewEnabled(driver: LinuxDriver): boolean {
  return !!driver.opts?.webviewEnabled;
}

function assertWebviewEnabled(driver: LinuxDriver): void {
  if (!isWebviewEnabled(driver)) {
    throw new errors.InvalidArgumentError(`Web view support must be enabled with the 'webviewEnabled' capability`);
  }
}

/**
 * @returns Browser info and the list of pages that the debugging endpoint of the app reports.
 *   An endpoint that is not reachable (no app, or the app was not started with the port) yields no pages.
 * @throws {errors.InvalidArgumentError} If web views are not enabled
 */
async function getWebViewDetails(driver: LinuxDriver): Promise<WebViewDetails> {
  assertWebviewEnabled(driver);
  const port = driver.webviewDevtoolsPort;
  if (!port) {
    throw new errors.InvalidArgumentError('The web view debugging port is not known');
  }
  const [info, pages] = await Promise.all([
    cdpRequest<CdpVersionInfo>(driver.log, port, '/json/version'),
    cdpRequest<CdpPage[]>(driver.log, port, '/json/list'),
  ]);
  return {
    port,
    info: info ?? undefined,
    pages: (pages ?? []).filter((page) => page.type === 'page'),
  };
}

async function cdpRequest<T>(log: AppiumLogger, port: number, endpoint: string): Promise<T | null> {
  try {
    const response = await fetch(`http://${CDP_HOST}:${port}${endpoint}`, {
      signal: AbortSignal.timeout(CDP_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  } catch (e) {
    log.debug(`CDP request to ${CDP_HOST}:${port}${endpoint} failed: ${(e as Error).message}`);
    return null;
  }
}
