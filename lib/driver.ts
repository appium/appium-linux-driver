import type {
  DefaultCreateSessionResult,
  DriverCaps,
  DriverOpts,
  ExternalDriver,
  HTTPBody,
  HTTPMethod,
  InitialOpts,
  RouteMatcher,
  StringRecord,
  TimeoutValue,
  W3CDriverCaps,
} from '@appium/types';
import type {Chromedriver} from 'appium-chromedriver';
import {BaseDriver, errors} from 'appium/driver.js';

import {
  AppManager,
  AtspiSession,
  SUPPORTED_STRATEGIES,
  WindowGoneError,
  isApplicationRunning,
  readAppTarget,
  readLaunchOptions,
} from './atspi/index.js';
import type {AppInfo, ObjectRef, OpenRequest, OpenedApp} from './atspi/index.js';
import {linuxScroll, performActions, releaseActions} from './commands/actions.js';
import {
  linuxActivateApp,
  linuxLaunchApp,
  linuxListApplications,
  linuxQueryAppState,
  linuxTerminateApp,
} from './commands/applications.js';
import {linuxGetClipboard, linuxSetClipboard} from './commands/clipboard.js';
import {getContexts, getCurrentContext, getWebViewDetails, linuxGetContexts, setContext} from './commands/context.js';
import {linuxListDisplays} from './commands/display.js';
import {
  active,
  clear,
  click,
  elementDisplayed,
  elementEnabled,
  elementSelected,
  getAttribute,
  getElementRect,
  getName,
  getText,
  setValue,
} from './commands/element.js';
import {execute} from './commands/execute.js';
import {findElOrEls} from './commands/find.js';
import {
  getElementScreenshot,
  getScreenshot,
  linuxTakeScreenshots,
  linuxTakeWindowScreenshot,
} from './commands/screenshot.js';
import {getPageSource} from './commands/source.js';
import {pickWebviewPort, withDebuggingPort} from './commands/webview-launch.js';
import {
  activateApplicationWindow,
  fullScreenWindow,
  getElementCenterInWindow,
  getElementWindowOrigin,
  getCompositorWindow,
  getWindowOrigin,
  getWindowHandle,
  getWindowHandles,
  getWindowRect,
  maximizeWindow,
  minimizeWindow,
  setWindow,
  setWindowRect,
} from './commands/window.js';
import {DEFAULT_LAUNCH_TIMEOUT_MS, LINUX_CONSTRAINTS} from './constraints.js';
import type {LinuxConstraints} from './constraints.js';
import {ElementRegistry} from './element-registry.js';
import {executeMethodMap} from './execute-method-map.js';
import {HelperManager, createHelperLauncher} from './helper/index.js';

// Everything but the driver's own routes goes to Chromedriver in a web view, including find and timeouts
const WEBVIEW_NO_PROXY: RouteMatcher[] = [
  ['GET', new RegExp('^/session/[^/]+/appium')],
  ['POST', new RegExp('^/session/[^/]+/appium')],
  ['GET', new RegExp('^/session/[^/]+/context')],
  ['POST', new RegExp('^/session/[^/]+/context')],
  ['POST', new RegExp('^/session/[^/]+/execute')],
  ['POST', new RegExp('^/session/[^/]+/execute/sync')],
  // Handled by the driver to keep the session timeouts across contexts
  ['POST', new RegExp('^/session/[^/]+/timeouts$')],
];

type LinuxDriverOpts = DriverOpts<LinuxConstraints>;
type LinuxDriverCaps = DriverCaps<LinuxConstraints>;
type W3CLinuxDriverCaps = W3CDriverCaps<LinuxConstraints>;

/** Appium driver that automates Linux desktop apps through the AT-SPI accessibility bus */
export class LinuxDriver
  extends BaseDriver<LinuxConstraints, StringRecord>
  implements ExternalDriver<LinuxConstraints, string, StringRecord>
{
  /** `linux:` execute methods, see `execute-method-map.ts` */
  static executeMethodMap = executeMethodMap;

  /** @internal Connection to the AT-SPI bus; set while a session is active */
  atspi: AtspiSession | null = null;
  /** @internal Root accessible of the application under test; null while there is none */
  appRef: ObjectRef | null = null;
  /** @internal Starts, finds and terminates applications; set while a session is active */
  apps: AppManager | null = null;
  /** @internal Window selected with `setWindow`; null until then, which means all windows */
  currentWindowRef: ObjectRef | null = null;
  /** @internal Where actions left the pointer on the screen; null until one moves it */
  pointerAt: {x: number; y: number} | null = null;
  /** @internal */
  elements = new ElementRegistry();
  /** @internal Tells whether the application under test still runs; unit tests replace it */
  isAppRunning: (app: AppInfo) => boolean = isApplicationRunning;
  /** @internal The native helper, started by the first command that needs it; tests may set a stand-in */
  helper = new HelperManager(createHelperLauncher(() => this.log));
  /** @internal Drives the selected web view; null in the native context */
  chromedriver: Chromedriver | null = null;
  /** @internal Name of the selected web view context; null in the native context */
  currentContext: string | null = null;
  /** @internal Debugging port that the apps started by the driver get; null if web views are not enabled */
  webviewDevtoolsPort: number | null = null;

  private appInfo: AppInfo | null = null;

  /** @param opts - Initial driver options, as passed by the Appium server */
  constructor(opts: InitialOpts = {} as InitialOpts) {
    super(opts);
    this.desiredCapConstraints = structuredClone(LINUX_CONSTRAINTS);
    this.locatorStrategies = [...SUPPORTED_STRATEGIES];
  }

  /** @returns Whether commands go to Chromedriver, which they do in a web view context */
  override proxyActive(_sessionId?: string): boolean {
    return this.chromedriver !== null;
  }

  /** @returns The routes that the driver handles itself in a web view context */
  override getProxyAvoidList(_sessionId?: string): RouteMatcher[] {
    return WEBVIEW_NO_PROXY;
  }

  override canProxy(): boolean {
    return true;
  }

  /** Hands an HTTP request and its response over to Chromedriver, in a web view context */
  proxyReqRes(...args: any[]): any {
    if (!this.chromedriver) {
      throw new errors.UnknownError('There is no web view to send the request to');
    }
    return (this.chromedriver.proxyReq as (...a: any[]) => any).apply(this.chromedriver, args);
  }

  /** Sends a command to Chromedriver, in a web view context */
  async proxyCommand(url: string, method: HTTPMethod, body: HTTPBody = null): Promise<any> {
    if (!this.chromedriver) {
      throw new errors.UnknownError('There is no web view to send the command to');
    }
    return await this.chromedriver.jwproxy.command(url, method, body);
  }

  /** Keeps the timeouts here, as they belong to the session, and mirrors them to Chromedriver in a web view */
  override async timeouts(
    type?: string,
    ms?: number | string,
    script?: TimeoutValue,
    pageLoad?: TimeoutValue,
    implicit?: TimeoutValue,
    command?: number,
  ): Promise<void> {
    if (type && ms !== undefined) {
      // The deprecated 'type'/'ms' form is validated by the base driver; only map it for mirroring
      const legacyMs = this.parseTimeoutArgument(ms);
      script = type === 'script' ? legacyMs : undefined;
      pageLoad = type === 'page load' ? legacyMs : undefined;
      implicit = type === 'implicit' ? legacyMs : undefined;
    }
    await super.timeouts(type, ms, script, pageLoad, implicit, command);
    for (const [name, value] of Object.entries({script, pageLoad, implicit})) {
      if (value !== undefined) {
        await this.chromedriver?.jwproxy.command('/timeouts', 'POST', {[name]: value});
      }
    }
  }

  /** @returns Whether the `webviewEnabled` capability is set */
  isWebviewEnabled(): boolean {
    return !!this.opts?.webviewEnabled;
  }

  /** @throws {errors.InvalidArgumentError} If web views are not enabled */
  assertWebviewEnabled(): void {
    if (!this.isWebviewEnabled()) {
      throw new errors.InvalidArgumentError(`Web view support must be enabled with the 'webviewEnabled' capability`);
    }
  }

  /** Stops Chromedriver, if any, and routes the commands back to AT-SPI */
  async stopChromedriver(): Promise<void> {
    const cd = this.chromedriver;
    this.resetWebviewState();
    if (cd) {
      try {
        await cd.stop();
      } catch (e) {
        this.log.warn(`Chromedriver cannot be stopped: ${(e as Error).message}`);
      }
    }
  }

  /** Stops a Chromedriver in the background; a failure is logged */
  private async stopQuietly(cd: Chromedriver | null): Promise<void> {
    try {
      await cd?.stop();
    } catch (e) {
      this.log.warn(`Chromedriver cannot be stopped: ${(e as Error).message}`);
    }
  }

  /** Forgets the selected web view, so the commands go to AT-SPI again; Chromedriver is stopped by `stopChromedriver` */
  resetWebviewState(): void {
    this.chromedriver = null;
    this.currentContext = null;
  }

  /**
   * Validates the capabilities, then launches (or attaches to) the app and waits for its accessibility tree.
   *
   * @param w3cCapabilities - The W3C capabilities of the new session
   * @returns The session id and the processed capabilities
   * @throws {errors.SessionNotCreatedError} If the AT-SPI bus is unreachable or the app does not show up
   */
  override async createSession(
    w3cCapabilities: W3CLinuxDriverCaps,
  ): Promise<DefaultCreateSessionResult<LinuxConstraints>> {
    const [sessionId, caps] = await super.createSession(w3cCapabilities);
    this.caps = caps as LinuxDriverCaps;
    // oxlint-disable-next-line no-self-assign -- narrows this.opts' type for the rest of the method
    this.opts = this.opts as LinuxDriverOpts;
    try {
      await this.startSession();
    } catch (e) {
      await this.deleteSession().catch((cleanupError) =>
        this.log.warn(`Cannot clean up the failed session: ${(cleanupError as Error).message}`),
      );
      throw e instanceof errors.SessionNotCreatedError || e instanceof errors.InvalidArgumentError
        ? e
        : new errors.SessionNotCreatedError((e as Error).message);
    }
    return [sessionId, caps];
  }

  /** Terminates the apps that the driver launched (unless `skipAppKill` is set), closes the AT-SPI connection and clears the state */
  override async deleteSession(): Promise<void> {
    await this.stopChromedriver();
    await this.apps?.shutdown(!this.opts?.skipAppKill);
    await this.helper.stop();
    this.atspi?.close();
    this.resetState();
    await super.deleteSession();
  }

  /**
   * Narrows the nullable session state for the commands that need the application under test.
   *
   * @returns The AT-SPI connection, the root accessible of the app and the process that owns it (null if unknown)
   * @throws {errors.NoSuchDriverError} If there is no active session
   * @throws {errors.UnknownError} If there is no application under test, or it has exited
   */
  requireApp(): {atspi: AtspiSession; appRef: ObjectRef; appPid: number | null} {
    const atspi = this.requireSession();
    if (!this.appRef) {
      throw new errors.UnknownError(
        `There is no application under test. Start one with 'linux: launchApp', or give 'appium:appPath' or 'appium:processId' to the session`,
      );
    }
    const appPid = this.appInfo?.pid ?? null;
    if (this.appInfo && !this.isAppRunning(this.appInfo)) {
      throw new errors.UnknownError(
        `The application under test (process ${appPid}) has exited, so it probably crashed. Start it again with 'linux: launchApp'`,
      );
    }
    return {atspi, appRef: this.appRef, appPid};
  }

  /**
   * @returns The AT-SPI connection, with or without an application under test
   * @throws {errors.NoSuchDriverError} If there is no active session
   */
  requireSession(): AtspiSession {
    if (!this.atspi) {
      throw new errors.NoSuchDriverError('There is no active session');
    }
    return this.atspi;
  }

  /**
   * @returns The manager of the applications of the session
   * @throws {errors.NoSuchDriverError} If there is no active session
   */
  requireApps(): AppManager {
    if (!this.apps) {
      throw new errors.NoSuchDriverError('There is no active session');
    }
    return this.apps;
  }

  /**
   * Makes the app the application under test: starts it, or finds it if it runs and `reuseRunning` is set.
   * Elements and the selected window of the previous one are forgotten; the previous one is left running.
   *
   * @throws {errors.InvalidArgumentError} If the target is missing or invalid
   */
  async openApplication(request: Omit<OpenRequest, 'timeoutMs'>): Promise<OpenedApp> {
    const timeoutMs = (this.opts.launchTimeout as number | undefined) ?? DEFAULT_LAUNCH_TIMEOUT_MS;
    const opened = await this.requireApps().open({...request, timeoutMs});
    this.setApplication(opened.info);
    return opened;
  }

  /** @returns The application under test, even if it has exited; null if there is none */
  getApplication(): AppInfo | null {
    return this.appInfo;
  }

  /** Makes the app the application under test, or none with null; forgets its elements and the selected window */
  setApplication(info: AppInfo | null): void {
    if (info && this.appInfo && info.pid !== null && info.pid === this.appInfo.pid) {
      this.appInfo = info; // the same app: its elements and window stay
      this.appRef = info.ref;
      return;
    }
    // The web view belongs to the previous app
    const previous = this.chromedriver;
    this.resetWebviewState();
    void this.stopQuietly(previous);
    this.appInfo = info;
    this.appRef = info?.ref ?? null;
    this.currentWindowRef = null;
    this.elements.clear();
  }

  /**
   * Runs `read` for the window that lookups and the page source are limited to: the current one (see `setWindow`)
   * unless `searchAllWindows` is set, else null for the whole application.
   *
   * @throws {errors.NoSuchWindowError} If `read` finds that the selected window was closed
   */
  async withSearchWindow<T>(read: (window: ObjectRef | null) => Promise<T>): Promise<T> {
    try {
      return await read(this.opts.searchAllWindows ? null : this.currentWindowRef);
    } catch (e) {
      if (e instanceof WindowGoneError) {
        throw new errors.NoSuchWindowError('The current window was closed; switch to another one');
      }
      throw e;
    }
  }

  /** @returns Applications that are registered with the AT-SPI registry */
  async listApplications(): Promise<AppInfo[]> {
    return await this.requireSession().listApplications();
  }

  private async startSession(): Promise<void> {
    const target = readAppTarget(this.opts as LinuxDriverOpts);
    const launchOptions = readLaunchOptions(this.opts as LinuxDriverOpts);
    const attachesToRunning = Boolean(target && (target.processId != null || this.opts.noReset));
    this.webviewDevtoolsPort = await pickWebviewPort(this.opts, attachesToRunning);
    if (this.webviewDevtoolsPort && target?.appPath) {
      launchOptions.arguments = withDebuggingPort(launchOptions.arguments, this.webviewDevtoolsPort, this.log);
    }
    try {
      this.atspi = await AtspiSession.connect();
    } catch (e) {
      throw new errors.SessionNotCreatedError((e as Error).message);
    }
    this.apps = new AppManager(this.atspi, this.log);
    // Toolkits that check the flag at startup (Qt, Chromium) must see it before the app starts
    await this.atspi.enableAccessibility();
    if (!target) {
      this.log.info(`No application under test; start one with 'linux: launchApp'`);
      return;
    }
    await this.openApplication({...target, ...launchOptions, reuseRunning: Boolean(this.opts.noReset)});
  }

  private resetState(): void {
    this.atspi = null;
    this.appRef = null;
    this.appInfo = null;
    this.currentWindowRef = null;
    this.pointerAt = null;
    this.apps = null;
    this.webviewDevtoolsPort = null;
    this.resetWebviewState();
    this.elements.clear();
  }
}

Object.assign(LinuxDriver.prototype, {
  // actions
  performActions,
  releaseActions,
  linuxScroll,
  // applications
  linuxActivateApp,
  linuxLaunchApp,
  linuxListApplications,
  linuxQueryAppState,
  linuxTerminateApp,
  // element
  active,
  click,
  clear,
  setValue,
  getText,
  getName,
  getAttribute,
  getElementRect,
  elementDisplayed,
  elementEnabled,
  elementSelected,
  // execute
  execute,
  // find
  findElOrEls,
  // context
  getCurrentContext,
  getContexts,
  setContext,
  getWebViewDetails,
  linuxGetContexts,
  // clipboard
  linuxGetClipboard,
  linuxSetClipboard,
  // display
  linuxListDisplays,
  // screenshot
  getScreenshot,
  getElementScreenshot,
  linuxTakeWindowScreenshot,
  linuxTakeScreenshots,
  // source
  getPageSource,
  // window
  activateApplicationWindow,
  getWindowHandle,
  getWindowHandles,
  getWindowRect,
  setWindow,
  setWindowRect,
  maximizeWindow,
  minimizeWindow,
  fullScreenWindow,
  getElementCenterInWindow,
  getElementWindowOrigin,
  getCompositorWindow,
  getWindowOrigin,
});
