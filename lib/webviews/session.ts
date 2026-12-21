import path from 'node:path';

import type {AppiumLogger, HTTPBody, HTTPMethod, RouteMatcher, StringRecord, TimeoutValue} from '@appium/types';
import type {Chromedriver, ChromedriverOpts} from 'appium-chromedriver';
import {errors} from 'appium/driver.js';
import {net} from 'appium/support.js';
import {ConditionUnmetError, waitForCondition} from 'asyncbox';

import {getModuleRoot} from '../utils/index.js';
import {CDP_HOST, pickWebviewPort, releaseWebviewPort, setDebuggingPort} from './launch.js';

/** Everything but the driver's own routes goes to Chromedriver while a web view is selected, including find and `execute/async` */
export const WEBVIEW_PROXY_AVOID_LIST: RouteMatcher[] = [
  ['GET', new RegExp('^/session/[^/]+/appium')],
  ['POST', new RegExp('^/session/[^/]+/appium')],
  ['GET', new RegExp('^/session/[^/]+/context')],
  ['POST', new RegExp('^/session/[^/]+/context')],
  ['POST', new RegExp('^/session/[^/]+/execute$')],
  ['POST', new RegExp('^/session/[^/]+/execute/sync$')],
  // Handled by the driver to keep the session timeouts across contexts
  ['GET', new RegExp('^/session/[^/]+/timeouts$')],
  ['POST', new RegExp('^/session/[^/]+/timeouts$')],
];

/**
 * The web views of the application under test of a session: the debugging port, the Chromedriver that drives the
 * selected one, and the context that is current. The commands go to Chromedriver while a web view is selected.
 */
export class WebViewSession {
  private chromedriver: Chromedriver | null = null;
  private pageId: string | null = null;
  private port: number | null = null;
  private pickedPort = false;
  /** Where the BiDi socket of the Chromedriver of the selected web view is; null if there is none or BiDi is off */
  private bidiUrl: string | null = null;
  /** The Chromedriver that was found for a browser, so that the next one for it need not look for it again */
  private found: {browser: string; executable: string} | null = null;
  /** What the last request to the debugging endpoint ended with; null if it answered */
  private endpointError: string | null = null;
  /** The Chromedrivers that are being stopped in the background; their processes may still exist */
  private readonly stopping = new Set<Promise<void>>();

  /**
   * @param host - The driver
   * @param isAppRunning - Tells whether the application under test is running, as a web view ends with it
   */
  constructor(
    private readonly host: WebViewHost,
    private readonly isAppRunning: () => boolean,
  ) {}

  /** @returns Whether the commands go to Chromedriver, which they do while a web view is selected */
  get isActive(): boolean {
    this.dropIfAppExited();
    return this.chromedriver !== null;
  }

  /**
   * @returns The BiDi socket of Chromedriver, which Appium forwards the BiDi connections that are made now to; null
   *   while no web view is selected, or if `chromedriverForwardBiDi` and the `webSocketUrl` of the client do not ask
   */
  get bidiProxyUrl(): string | null {
    return this.isActive && this.wantsBiDi() ? this.bidiUrl : null;
  }

  /** @returns The BiDi frame field that carries the channel of Chromedriver's BiDi, if its socket is forwarded to */
  get bidiProxyChannelKey(): string | null {
    return this.bidiProxyUrl ? CHROMEDRIVER_BIDI_CHANNEL_KEY : null;
  }

  /** @returns `NATIVE_APP`, or `WEBVIEW_<id>` of the selected web view */
  get contextName(): string {
    this.dropIfAppExited();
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
    this.dropIfAppExited();
    if (!this.isEnabled()) {
      return [NATIVE_APP];
    }
    const pages = await this.readPages(CDP_REQUEST_TIMEOUT_MS);
    return [NATIVE_APP, ...pages.map((page) => `${WEBVIEW_PREFIX}${page.id}`)];
  }

  /**
   * @param waitMs - How long to wait for at least one web view to appear, in milliseconds
   * @returns The contexts with the details of each web view
   * @throws {errors.InvalidArgumentError} If web views are not enabled
   */
  async describeContexts(waitMs: number): Promise<{id: string; [key: string]: unknown}[]> {
    this.assertEnabled();
    const deadline = performance.now() + waitMs;
    // A hung endpoint must not hold the command past the time that it was given
    const requestTimeout = () =>
      waitMs > 0
        ? Math.min(
            CDP_REQUEST_TIMEOUT_MS,
            Math.max(MIN_CDP_REQUEST_TIMEOUT_MS, Math.ceil(deadline - performance.now())),
          )
        : CDP_REQUEST_TIMEOUT_MS;
    let pages: Awaited<ReturnType<typeof this.readPages>> = [];
    // No web view in time is an answer, too
    await waitForCondition(async () => (pages = await this.readPages(requestTimeout())).length > 0, {
      waitMs,
      intervalMs: WEBVIEW_POLL_INTERVAL_MS,
    }).catch((e) => {
      if (!ConditionUnmetError.is(e)) {
        throw e;
      }
    });
    return [{id: NATIVE_APP}, ...pages.map((page) => ({...page, id: `${WEBVIEW_PREFIX}${page.id}`}))];
  }

  /**
   * Makes the context the current one. A Chromedriver is attached to the browser, so it switches to another page of it
   * by itself; if it cannot, a web view gets a new Chromedriver, which replaces the previous one only once it runs, so
   * a failed switch keeps the previous context.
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
    const page = await this.findPage(name);
    if (this.chromedriver && this.pageId === page.id) {
      return; // already there
    }
    if (await this.selectPageOfCurrentChromedriver(page.id)) {
      return;
    }
    const browser = await this.readBrowser();
    if (/\bEdg\//.test(browser ?? '')) {
      throw new errors.InvalidArgumentError('Microsoft Edge web views are not supported');
    }
    const started = await this.startChromedriver(page.id, browser);
    if (browser && started.cd.chromedriver) {
      this.found = {browser, executable: started.cd.chromedriver};
    }
    const previous = this.chromedriver;
    this.chromedriver = started.cd;
    this.pageId = page.id;
    this.bidiUrl = started.bidiUrl;
    // The new context is usable already; the next start waits for the old process
    if (previous) {
      void this.stopInBackground(previous);
    }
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
    this.found = null;
    const cd = this.chromedriver;
    this.forget();
    if (cd) {
      void this.stopInBackground(cd);
    }
  }

  /** Ends the use of web views by the session: stops Chromedriver and frees the port */
  async dispose(): Promise<void> {
    await this.leave();
    this.found = null;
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
  async sendCommand(url: string, method: HTTPMethod, body: HTTPBody = null): Promise<any> {
    return await this.requireChromedriver().jwproxy.command(url, method, body);
  }

  /** Hands an HTTP request and its response over to the Chromedriver of the selected web view */
  proxyRequest(...args: any[]): any {
    const cd = this.requireChromedriver();
    return (cd.proxyReq as (...a: any[]) => any).apply(cd, args);
  }

  /** Gives the Chromedriver of the selected web view the timeouts of the session, as far as it goes: a failure is logged */
  async mirrorTimeouts(): Promise<void> {
    if (!this.chromedriver) {
      return;
    }
    try {
      await this.chromedriver.jwproxy.command('/timeouts', 'POST', this.currentTimeouts());
    } catch (e) {
      this.host.log.warn(`Cannot set the timeouts of the web view: ${(e as Error).message}`);
    }
  }

  /** The timeouts of the session, including an explicit `null` (no timeout) */
  private currentTimeouts(): {implicit: TimeoutValue; pageLoad: TimeoutValue; script: TimeoutValue} {
    return {
      implicit: this.host.implicitWaitMs,
      pageLoad: this.host.pageLoadTimeoutMs,
      script: this.host.scriptTimeoutMs,
    };
  }

  /**
   * @param name - `WEBVIEW_<id>`, or the id alone
   * @returns The page of the app that the name stands for
   * @throws {errors.InvalidArgumentError} If web views are not enabled, or the app has no such page
   */
  private async findPage(name: string): Promise<CdpPage> {
    this.assertEnabled();
    const pageId = name.startsWith(WEBVIEW_PREFIX) ? name.slice(WEBVIEW_PREFIX.length) : name;
    this.dropIfAppExited();
    const page = (await this.readPages(CDP_REQUEST_TIMEOUT_MS)).find((p) => p.id === pageId);
    if (!page) {
      throw new errors.InvalidArgumentError(
        `Web view not found: ${name}` +
          (this.endpointError
            ? `. The debugging endpoint at ${CDP_HOST}:${this.port} does not answer: ${this.endpointError}`
            : ''),
      );
    }
    return page;
  }

  /**
   * Starts a Chromedriver that is attached to the browser of the app and has switched to the page, with the timeouts
   * of the session. It is stopped again if any of that fails.
   *
   * @param pageId - The page to switch to
   * @param browser - The browser of the app, such as `Chrome/150.0.0.1`; null if it does not tell
   * @returns The Chromedriver, and its BiDi socket if the session asks for BiDi and Chromedriver has one
   */
  private async startChromedriver(
    pageId: string,
    browser: string | null,
  ): Promise<{cd: Chromedriver; bidiUrl: string | null}> {
    const port = String(await net.getFreePort({host: CDP_HOST})); // each Chromedriver has its own
    const {Chromedriver} = await import('appium-chromedriver'); // it is heavy, and most sessions have no web view
    const opts = getChromedriverOpts(this.host, browser, port);
    // The one that was found for this browser is used again, without looking at the executables once more
    if (this.found && this.found.browser === browser && !opts.executable) {
      opts.executable = this.found.executable;
    }
    const cd = new Chromedriver(opts);
    cd.on(Chromedriver.EVENT_CHANGED, (msg: {state: string}) => {
      // An unexpected exit must not leave the proxy pointing at a dead process
      if (msg.state === Chromedriver.STATE_STOPPED && this.chromedriver === cd) {
        this.host.log.warn('Chromedriver has stopped unexpectedly. Switching back to the native context');
        this.forget();
      }
    });
    try {
      // The address is ours: the one in the page description comes from whatever listens on the port
      const sessionCaps = await cd.start({
        'goog:chromeOptions': {debuggerAddress: `${CDP_HOST}:${this.port}`},
        ...(this.wantsBiDi() ? {webSocketUrl: true} : {}),
      });
      const bidiUrl = this.readBiDiUrl(sessionCaps);
      await selectPage(cd, pageId);
      // Timeouts belong to the session, but a new Chromedriver session starts with its defaults
      await cd.jwproxy.command('/timeouts', 'POST', this.currentTimeouts());
      return {cd, bidiUrl};
    } catch (e) {
      await this.stopQuietly(cd);
      throw e;
    }
  }

  /** @returns Whether the Chromedriver that runs now has switched to the page; false if there is none, or it cannot */
  private async selectPageOfCurrentChromedriver(pageId: string): Promise<boolean> {
    if (!this.chromedriver) {
      return false;
    }
    try {
      await selectPage(this.chromedriver, pageId);
    } catch (e) {
      this.host.log.debug(`Chromedriver cannot switch to the page, starting another one: ${(e as Error).message}`);
      return false;
    }
    this.pageId = pageId;
    return true;
  }

  /** @returns Whether Chromedriver gets a BiDi socket: the driver forwards BiDi, and the client asked for BiDi */
  private wantsBiDi(): boolean {
    return Boolean(this.host.opts?.chromedriverForwardBiDi && this.host.opts?.webSocketUrl);
  }

  /** @returns The BiDi socket that the session capabilities of Chromedriver name; null if BiDi is off or it has none */
  private readBiDiUrl(sessionCaps: unknown): string | null {
    if (!this.wantsBiDi()) {
      return null;
    }
    const url = (sessionCaps as {webSocketUrl?: unknown} | null)?.webSocketUrl;
    if (typeof url !== 'string' || !isLocalWebSocketUrl(url)) {
      this.host.log.warn(
        `Chromedriver gave no BiDi socket on this machine (${JSON.stringify(url)}), so the BiDi connections stay with the driver`,
      );
      return null;
    }
    return url;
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

  /** The web view ends with its app, and Chromedriver, which is attached to the browser, does not notice it */
  private dropIfAppExited(): void {
    if (this.chromedriver && !this.isAppRunning()) {
      this.host.log.warn('The application under test has exited. Switching back to the native context');
      this.release();
    }
  }

  private forget(): void {
    this.chromedriver = null;
    this.pageId = null;
    this.bidiUrl = null;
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
      ? pages.filter(
          (p): p is CdpPage =>
            p?.type === 'page' && typeof p.id === 'string' && !String(p.url ?? '').startsWith(EXTENSION_URL_PREFIX),
        )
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
      const body = await response.json();
      this.endpointError = null;
      return body;
    } catch (e) {
      this.endpointError = (e as Error).message;
      this.host.log.debug(`CDP request to ${CDP_HOST}:${this.port}${endpoint} failed: ${(e as Error).message}`);
      return null;
    }
  }
}

/**
 * @internal Exported for the tests of the options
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

/** @returns Whether the URL is a WebSocket on this machine, which is where a Chromedriver that we started listens */
function isLocalWebSocketUrl(url: string): boolean {
  try {
    const {protocol, hostname} = new URL(url);
    return protocol === 'ws:' && LOOPBACK_HOSTS.includes(hostname);
  } catch {
    return false;
  }
}

/** The name of the context of the accessibility tree */
const NATIVE_APP = 'NATIVE_APP';
/** The prefix of the name of a context of a web view; the rest is the id of its page */
const WEBVIEW_PREFIX = 'WEBVIEW_';

/** A debuggable target reported by the CDP `/json/list` endpoint */
interface CdpPage {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
  [key: string]: unknown;
}

/** What the session reads of the driver */
interface WebViewHost {
  readonly log: AppiumLogger;
  readonly opts: StringRecord;
  readonly basePath: string;
  readonly implicitWaitMs: TimeoutValue;
  readonly pageLoadTimeoutMs: TimeoutValue;
  readonly scriptTimeoutMs: TimeoutValue;
  isFeatureEnabled(name: string): boolean;
}

/** The frame field of Chromedriver's BiDi that tells the channel of a command */
const CHROMEDRIVER_BIDI_CHANNEL_KEY = 'goog:channel';
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const CHROMEDRIVER_AUTODOWNLOAD_FEATURE = 'chromedriver_autodownload';
const CHROMEDRIVER_ANY_EXECUTABLE_FEATURE = 'chromedriver_allow_any_executable';
const CDP_REQUEST_TIMEOUT_MS = 10_000;
const MIN_CDP_REQUEST_TIMEOUT_MS = 500;
const WEBVIEW_POLL_INTERVAL_MS = 500;
/** The pages of extensions (a popup, for one) are no web views that Chromedriver lists */
const EXTENSION_URL_PREFIX = 'chrome-extension://';
