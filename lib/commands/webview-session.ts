import path from 'node:path';

import type {AppiumLogger, HTTPBody, HTTPMethod, StringRecord, TimeoutValue} from '@appium/types';
import {Chromedriver} from 'appium-chromedriver';
import type {ChromedriverOpts} from 'appium-chromedriver';
import {errors} from 'appium/driver.js';
import {net} from 'appium/support.js';

import {getModuleRoot} from '../utils/index.js';
import {CDP_HOST, pickWebviewPort, releaseWebviewPort, setDebuggingPort} from './webview-launch.js';

/** The name of the context of the accessibility tree */
export const NATIVE_APP = 'NATIVE_APP';
/** The prefix of the name of a context of a web view; the rest is the id of its page */
export const WEBVIEW_PREFIX = 'WEBVIEW_';

/** A debuggable target reported by the CDP `/json/list` endpoint */
export interface CdpPage {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
  [key: string]: unknown;
}

/** What the session reads of the driver */
export interface WebViewHost {
  readonly log: AppiumLogger;
  readonly opts: StringRecord;
  readonly basePath: string;
  readonly implicitWaitMs: TimeoutValue;
  readonly pageLoadTimeoutMs: TimeoutValue;
  readonly scriptTimeoutMs: TimeoutValue;
  isFeatureEnabled(name: string): boolean;
}

/** The timeouts to hand to Chromedriver; a missing one is left as it is */
export interface TimeoutValues {
  script?: TimeoutValue;
  pageLoad?: TimeoutValue;
  implicit?: TimeoutValue;
}

const CHROMEDRIVER_AUTODOWNLOAD_FEATURE = 'chromedriver_autodownload';
const CHROMEDRIVER_ANY_EXECUTABLE_FEATURE = 'chromedriver_allow_any_executable';
const CDP_REQUEST_TIMEOUT_MS = 10_000;
const MIN_CDP_REQUEST_TIMEOUT_MS = 500;
const WEBVIEW_POLL_INTERVAL_MS = 500;

/**
 * The web views of the application under test of a session: the debugging port, the Chromedriver that drives the
 * selected one, and the context that is current. The commands go to Chromedriver while a web view is selected.
 */
export class WebViewSession {
  private chromedriver: Chromedriver | null = null;
  private pageId: string | null = null;
  private port: number | null = null;
  private pickedPort = false;
  /** The Chromedrivers that are being stopped in the background; their processes may still exist */
  private readonly stopping = new Set<Promise<void>>();

  constructor(private readonly host: WebViewHost) {}

  /** @returns Whether the commands go to Chromedriver, which they do while a web view is selected */
  get isActive(): boolean {
    return this.chromedriver !== null;
  }

  /** @returns `NATIVE_APP`, or `WEBVIEW_<id>` of the selected web view */
  get contextName(): string {
    return this.pageId === null ? NATIVE_APP : `${WEBVIEW_PREFIX}${this.pageId}`;
  }

  /**
   * Chooses the debugging port of the session, if `webviewEnabled` is set.
   *
   * @param attachesToRunning - Whether the session starts with an app that may already run without the flag
   * @throws {errors.InvalidArgumentError} If the port is needed and missing, or invalid
   */
  async prepare(attachesToRunning: boolean): Promise<void> {
    this.port = await pickWebviewPort(this.host.opts, attachesToRunning);
    this.pickedPort = this.port !== null && this.host.opts.webviewDevtoolsPort == null;
  }

  /** @returns The arguments of an app that the driver starts: with the debugging flag if web views are enabled */
  addLaunchArguments(args?: string[]): string[] | undefined {
    return this.port === null ? args : setDebuggingPort(args, this.port, this.host.log);
  }

  /** @returns `NATIVE_APP` followed by one `WEBVIEW_<id>` entry per page that the app exposes */
  async listContexts(): Promise<string[]> {
    if (!this.isEnabled()) {
      return [NATIVE_APP];
    }
    const pages = await this.readPages(CDP_REQUEST_TIMEOUT_MS);
    return [NATIVE_APP, ...pages.map((page) => `${WEBVIEW_PREFIX}${page.id}`)];
  }

  /**
   * @param waitMs - How long to wait for at least one web view to appear
   * @returns The contexts with the details of each web view
   * @throws {errors.InvalidArgumentError} If web views are not enabled
   */
  async describeContexts(waitMs: number): Promise<{id: string; [key: string]: unknown}[]> {
    this.assertEnabled();
    const deadline = Date.now() + waitMs;
    let pages = await this.readPages(CDP_REQUEST_TIMEOUT_MS);
    while (!pages.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(WEBVIEW_POLL_INTERVAL_MS, deadline - Date.now())));
      // A hung endpoint must not hold the command past the time that it was given
      pages = await this.readPages(
        Math.min(CDP_REQUEST_TIMEOUT_MS, Math.max(MIN_CDP_REQUEST_TIMEOUT_MS, deadline - Date.now())),
      );
    }
    return [{id: NATIVE_APP}, ...pages.map((page) => ({...page, id: `${WEBVIEW_PREFIX}${page.id}`}))];
  }

  /**
   * Makes the context the current one. A web view gets a new Chromedriver, attached to its page, and it replaces the
   * one of the previous web view only once it runs, so a failed switch keeps the previous context.
   *
   * @param name - `NATIVE_APP` (or nothing) or `WEBVIEW_<id>`
   * @throws {errors.InvalidArgumentError} If web views are not enabled, or the web view does not exist or cannot be driven
   * @throws {Error} If Chromedriver cannot start or attach, for instance because its version does not fit
   */
  async switchTo(name?: string | null): Promise<void> {
    if (!name || name === NATIVE_APP) {
      await this.leave();
      return;
    }
    this.assertEnabled();
    const pageId = name.startsWith(WEBVIEW_PREFIX) ? name.slice(WEBVIEW_PREFIX.length) : name;
    const page = (await this.readPages(CDP_REQUEST_TIMEOUT_MS)).find((p) => p.id === pageId);
    if (!page) {
      throw new errors.InvalidArgumentError(`Web view not found: ${name}`);
    }
    const browser = await this.readBrowser();
    if (/\bEdg\//.test(browser ?? '')) {
      throw new errors.InvalidArgumentError('Microsoft Edge web views are not supported');
    }
    await this.settleStops();

    const port = String(await net.getFreePort({host: CDP_HOST})); // each Chromedriver has its own
    const cd = new Chromedriver(getChromedriverOpts(this.host, browser, port));
    cd.on(Chromedriver.EVENT_CHANGED, (msg: {state: string}) => {
      // An unexpected exit must not leave the proxy pointing at a dead process
      if (msg.state === Chromedriver.STATE_STOPPED && this.chromedriver === cd) {
        this.host.log.warn('Chromedriver has stopped unexpectedly. Switching back to the native context');
        this.forget();
      }
    });
    try {
      // The address is ours: the one in the page description comes from whatever listens on the port
      await cd.start({'goog:chromeOptions': {debuggerAddress: `${CDP_HOST}:${this.port}`}});
      await selectPage(cd, page.id);
      // Timeouts belong to the session, but a new Chromedriver session starts with its defaults
      await cd.jwproxy.command('/timeouts', 'POST', {
        implicit: this.host.implicitWaitMs,
        pageLoad: this.host.pageLoadTimeoutMs,
        script: this.host.scriptTimeoutMs,
      });
    } catch (e) {
      await this.stopQuietly(cd);
      throw e;
    }
    const previous = this.chromedriver;
    this.chromedriver = cd;
    this.pageId = page.id;
    await this.stopQuietly(previous);
  }

  /** Goes back to the native context and waits for Chromedriver to stop */
  async leave(): Promise<void> {
    const cd = this.chromedriver;
    this.forget();
    await this.stopQuietly(cd);
    await this.settleStops();
  }

  /** Goes back to the native context at once; Chromedriver is stopped in the background */
  release(): void {
    const cd = this.chromedriver;
    this.forget();
    if (cd) {
      void this.stopInBackground(cd);
    }
  }

  /** Ends the use of web views by the session: stops Chromedriver and frees the port */
  async dispose(): Promise<void> {
    await this.leave();
    if (this.pickedPort) {
      releaseWebviewPort(this.port);
    }
    this.port = null;
    this.pickedPort = false;
  }

  /** Runs a script in the selected page */
  async execute(script: string, args: unknown): Promise<unknown> {
    return await this.requireChromedriver().jwproxy.command('/execute/sync', 'POST', {script, args: args ?? []});
  }

  /** Sends a command to the Chromedriver of the selected web view */
  async command(url: string, method: HTTPMethod, body: HTTPBody = null): Promise<any> {
    return await this.requireChromedriver().jwproxy.command(url, method, body);
  }

  /** Hands an HTTP request and its response over to the Chromedriver of the selected web view */
  proxyRequest(...args: any[]): any {
    const cd = this.requireChromedriver();
    return (cd.proxyReq as (...a: any[]) => any).apply(cd, args);
  }

  /** Sets the timeouts of the Chromedriver of the selected web view, as far as it goes: a failure is logged */
  async mirrorTimeouts(values: TimeoutValues): Promise<void> {
    if (!this.chromedriver) {
      return;
    }
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) {
        continue;
      }
      try {
        await this.chromedriver.jwproxy.command('/timeouts', 'POST', {[name]: value});
      } catch (e) {
        this.host.log.warn(`Cannot set the ${name} timeout of the web view: ${(e as Error).message}`);
      }
    }
  }

  private isEnabled(): boolean {
    return Boolean(this.host.opts?.webviewEnabled);
  }

  private assertEnabled(): void {
    if (!this.isEnabled()) {
      throw new errors.InvalidArgumentError(`Web view support must be enabled with the 'webviewEnabled' capability`);
    }
  }

  private requireChromedriver(): Chromedriver {
    if (!this.chromedriver) {
      throw new errors.UnknownError('There is no web view selected');
    }
    return this.chromedriver;
  }

  private forget(): void {
    this.chromedriver = null;
    this.pageId = null;
  }

  private async stopQuietly(cd: Chromedriver | null): Promise<void> {
    try {
      await cd?.stop();
    } catch (e) {
      this.host.log.warn(`Chromedriver cannot be stopped: ${(e as Error).message}`);
    }
  }

  private async stopInBackground(cd: Chromedriver): Promise<void> {
    const stop = this.stopQuietly(cd);
    this.stopping.add(stop);
    try {
      await stop;
    } finally {
      this.stopping.delete(stop);
    }
  }

  /** Waits for the Chromedrivers that are being stopped in the background */
  private async settleStops(): Promise<void> {
    await Promise.all(this.stopping);
  }

  /** @returns The pages of the app; none if the endpoint is not reachable (no app, or it has no debugging port) */
  private async readPages(timeoutMs: number): Promise<CdpPage[]> {
    this.assertEnabled();
    const pages = await this.requestCdp('/json/list', timeoutMs);
    return Array.isArray(pages)
      ? pages.filter((p): p is CdpPage => p?.type === 'page' && typeof p.id === 'string')
      : [];
  }

  /** @returns The browser of the app, such as `Chrome/150.0.0.1`; null if the endpoint does not tell */
  private async readBrowser(): Promise<string | null> {
    const info = await this.requestCdp('/json/version', CDP_REQUEST_TIMEOUT_MS);
    return typeof info?.Browser === 'string' ? info.Browser : null;
  }

  private async requestCdp(endpoint: string, timeoutMs: number): Promise<any> {
    if (!this.port) {
      throw new errors.InvalidArgumentError('The web view debugging port is not known');
    }
    try {
      const response = await fetch(`http://${CDP_HOST}:${this.port}${endpoint}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return await response.json();
    } catch (e) {
      this.host.log.debug(`CDP request to ${CDP_HOST}:${this.port}${endpoint} failed: ${(e as Error).message}`);
      return null;
    }
  }
}

/**
 * @param host - The driver, for the capabilities and the insecure features
 * @param browser - The browser of the web view, such as `Chrome/150.0.0.1`
 * @param port - The port for Chromedriver to listen on
 * @returns The options of a Chromedriver. The download needs the `chromedriver_autodownload` feature, and an executable
 *   that is not a known build the `chromedriver_allow_any_executable` one.
 */
export function getChromedriverOpts(host: WebViewHost, browser: string | null, port: string): ChromedriverOpts {
  const {chromedriverExecutable, chromedriverExecutableDir} = host.opts as {
    chromedriverExecutable?: string;
    chromedriverExecutableDir?: string;
  };
  return {
    details: browser ? {info: {Browser: browser}} : undefined,
    port,
    ...(chromedriverExecutable ? {executable: chromedriverExecutable} : {}),
    // Any explicit dir makes Chromedriver select a version matching the app instead of a fixed default
    executableDir: chromedriverExecutableDir ?? path.join(getModuleRoot(), 'chromedriver'),
    isAutodownloadEnabled: host.isFeatureEnabled(CHROMEDRIVER_AUTODOWNLOAD_FEATURE),
    allowUnverifiedExecutable: host.isFeatureEnabled(CHROMEDRIVER_ANY_EXECUTABLE_FEATURE),
    ...(host.basePath ? {reqBasePath: host.basePath} : {}),
  };
}

/**
 * Chromedriver attaches to the browser, so the requested page must be selected explicitly.
 *
 * @throws {errors.NoSuchWindowError} If Chromedriver does not see the page
 */
async function selectPage(cd: Pick<Chromedriver, 'jwproxy'>, pageId: string): Promise<void> {
  const handles: string[] = await cd.jwproxy.command('/window/handles', 'GET');
  const handle = handles.find((h) => h === pageId || h === `CDwindow-${pageId}`);
  if (!handle) {
    throw new errors.NoSuchWindowError(`Chromedriver does not see the web view '${pageId}'`);
  }
  await cd.jwproxy.command('/window', 'POST', {handle});
}
