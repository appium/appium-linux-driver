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
import {BaseDriver, DeviceSettings, errors} from 'appium/driver.js';

import {
  AppManager,
  AtspiSession,
  SUPPORTED_STRATEGIES,
  WindowGoneError,
  getRefKey,
  isApplicationRunning,
  readAppTarget,
  readLaunchOptions,
} from './atspi/index.js';
import type {AppInfo, ObjectRef, OpenRequest, OpenedApp, WindowInfo} from './atspi/index.js';
import {linuxScroll, performActions, releaseActions} from './commands/actions.js';
import {
  linuxActivateApp,
  linuxLaunchApp,
  linuxListApplications,
  linuxQueryAppState,
  linuxTerminateApp,
} from './commands/applications.js';
import {linuxGetClipboard, linuxSetClipboard} from './commands/clipboard.js';
import {getContexts, getCurrentContext, linuxGetContexts, setContext} from './commands/context.js';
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
import {linuxGetMediaStreamCapabilities, linuxStartMediaStream, linuxStopMediaStream} from './commands/media-stream.js';
import {
  getElementScreenshot,
  getScreenshot,
  linuxTakeScreenshots,
  linuxTakeWindowScreenshot,
} from './commands/screenshot.js';
import {getPageSource} from './commands/source.js';
import {
  activateApplicationWindow,
  closeWindow,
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
import {
  DEFAULT_ELEMENTS_CACHE_OVERFLOW_POLICY,
  ELEMENTS_CACHE_OVERFLOW_POLICIES,
  ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING,
  ElementRegistry,
} from './element-registry.js';
import {executeMethodMap} from './execute-method-map.js';
import {HelperManager, ScreenStreamer, createHelperLauncher, createStreamerLauncher} from './helper/index.js';
import {MEDIA_STREAM_BIDI_EVENTS, MediaStreamSession} from './streams/index.js';
import {WEBVIEW_PROXY_AVOID_LIST, WebViewSession} from './webviews/index.js';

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

  /** The BiDi events that the driver emits itself: the pictures and video of the screen, see `streams/` */
  static newBidiEvents = MEDIA_STREAM_BIDI_EVENTS;

  /** @internal Connection to the AT-SPI bus; set while a session is active */
  atspi: AtspiSession | null = null;
  /** @internal Root accessible of the application under test; null while there is none */
  appRef: ObjectRef | null = null;
  /** @internal Starts, finds and terminates applications; set while a session is active */
  apps: AppManager | null = null;
  /** @internal Window selected with `setWindow`; null until then, which means all windows */
  currentWindowRef: ObjectRef | null = null;
  /**
   * @internal Windows that `closeWindow` asked to close, by ref key. True while the compositor has seen one go and the
   * toolkit has not hidden it yet
   */
  readonly closeRequests = new Map<string, boolean>();
  /** @internal Set when `closeWindow` left no window, so that the app is expected to exit */
  closedLastWindow = false;
  /** @internal Where actions left the pointer on the screen; null until one moves it */
  pointerAt: {x: number; y: number} | null = null;
  /** @internal */
  elements = new ElementRegistry();
  /** @internal Tells whether the application under test still runs; unit tests replace it */
  isAppRunning: (app: AppInfo) => boolean = isApplicationRunning;
  /** @internal The native helper, started by the first command that needs it; tests may set a stand-in */
  helper = new HelperManager(createHelperLauncher(() => this.log));
  /** @internal The web views of the application under test, and the debugging port that they are reached by */
  webviews = new WebViewSession(this, () => !this.appInfo || this.isAppRunning(this.appInfo));

  /** @internal Streams the screen through PipeWire, if the streamer is installed; tests may set a stand-in */
  streamer = new ScreenStreamer(createStreamerLauncher(() => this.log));
  /** @internal The stream of the screen as BiDi events; it ends with the session */
  streams = new MediaStreamSession(this);

  private appInfo: AppInfo | null = null;

  /** @param opts - Initial driver options, as passed by the Appium server */
  constructor(opts: InitialOpts = {} as InitialOpts) {
    super(opts);
    this.desiredCapConstraints = structuredClone(LINUX_CONSTRAINTS);
    this.locatorStrategies = [...SUPPORTED_STRATEGIES];
    this.settings = new DeviceSettings(
      {[ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING]: DEFAULT_ELEMENTS_CACHE_OVERFLOW_POLICY},
      async (name, value) => this.validateSetting(name, value),
    );
  }

  /** @returns The BiDi socket of Chromedriver while a web view is selected and `chromedriverForwardBiDi` is set, else null */
  override get bidiProxyUrl(): string | null {
    return this.webviews.bidiProxyUrl;
  }

  /** @returns The frame field that carries the channel of Chromedriver's BiDi, if its socket is proxied */
  override get bidiProxyChannelKey(): string | null {
    return this.webviews.bidiProxyChannelKey;
  }

  /** @returns Whether commands go to Chromedriver, which they do while a web view is selected */
  override proxyActive(_sessionId?: string): boolean {
    return this.webviews.isActive;
  }

  /** @returns The routes that the driver handles itself while a web view is selected */
  override getProxyAvoidList(_sessionId?: string): RouteMatcher[] {
    return WEBVIEW_PROXY_AVOID_LIST;
  }

  /** @returns Always true: the commands can go to Chromedriver */
  override canProxy(): boolean {
    return true;
  }

  /** Hands an HTTP request and its response over to Chromedriver, while a web view is selected */
  proxyReqRes(...args: any[]): any {
    return this.webviews.proxyRequest(...args);
  }

  /** Sends a command to Chromedriver, while a web view is selected; Appium does it for the commands of plugins */
  async proxyCommand(url: string, method: HTTPMethod, body: HTTPBody = null): Promise<any> {
    return await this.webviews.sendCommand(url, method, body);
  }

  /** Keeps the timeouts here, as they belong to the session, and mirrors them to Chromedriver while a web view is selected */
  override async timeouts(
    type?: string,
    ms?: number | string,
    script?: TimeoutValue,
    pageLoad?: TimeoutValue,
    implicit?: TimeoutValue,
    command?: number,
  ): Promise<void> {
    await super.timeouts(type, ms, script, pageLoad, implicit, command);
    await this.webviews.mirrorTimeouts();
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
    await this.streams.stopAll();
    await this.webviews.dispose();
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
        `The application under test (process ${appPid}) has exited: it closed by itself or crashed. Start it again with 'linux: launchApp'`,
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
    // The app gets the port of the web views, if it is started
    const args = request.appPath ? this.webviews.addLaunchArguments(request.arguments) : request.arguments;
    const opened = await this.requireApps().open({...request, arguments: args, timeoutMs});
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
    this.webviews.release(); // the web view belongs to the previous app
    this.appInfo = info;
    this.appRef = info?.ref ?? null;
    this.currentWindowRef = null;
    this.closedLastWindow = false;
    this.elements.clear();
  }

  /**
   * @returns The windows of the app, without those that `closeWindow` asked to close and that the toolkit keeps,
   *   hidden; one that the app shows again is among them
   */
  async listOpenWindows(appRef: ObjectRef): Promise<WindowInfo[]> {
    const windows = await this.requireSession().listWindows(appRef);
    return windows.filter((w) => {
      if (!w.hidden || !this.closeRequests.has(getRefKey(w.ref))) {
        return true;
      }
      this.closeRequests.set(getRefKey(w.ref), false); // the toolkit followed: shown again, it is like any other
      return false;
    });
  }

  /**
   * Runs `read` for the window that lookups and the page source are limited to: the current one (see `setWindow`)
   * unless `searchAllWindows` is set, else null for the whole application.
   *
   * @throws {errors.NoSuchWindowError} If `read` finds that the selected window was closed
   */
  async withSearchWindow<T>(read: (window: ObjectRef | null) => Promise<T>): Promise<T> {
    const window = this.opts.searchAllWindows ? null : this.currentWindowRef;
    try {
      // A closed window that the toolkit keeps would still be searched
      if (window && this.closeRequests.has(getRefKey(window))) {
        const open = await this.listOpenWindows(this.requireApp().appRef);
        if (!open.some((w) => getRefKey(w.ref) === getRefKey(window))) {
          throw new WindowGoneError();
        }
      }
      return await read(window);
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

  /**
   * @param name - Name of the setting
   * @param value - The new value
   * @throws {errors.InvalidArgumentError} If the value is not one that the setting accepts
   */
  private validateSetting(name: string, value: unknown): void {
    if (name === ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING && !ELEMENTS_CACHE_OVERFLOW_POLICIES.includes(value as any)) {
      throw new errors.InvalidArgumentError(
        `'${name}' must be one of ${ELEMENTS_CACHE_OVERFLOW_POLICIES.map((p) => `'${p}'`).join(', ')}; got ${JSON.stringify(value)}`,
      );
    }
  }

  private async startSession(): Promise<void> {
    const target = readAppTarget(this.opts as LinuxDriverOpts);
    const launchOptions = readLaunchOptions(this.opts as LinuxDriverOpts);
    await this.webviews.prepare(Boolean(target && (target.processId != null || this.opts.noReset)));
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
    this.closeRequests.clear();
    this.closedLastWindow = false;
    this.pointerAt = null;
    this.apps = null;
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
  linuxGetContexts,
  // media stream
  linuxStartMediaStream,
  linuxStopMediaStream,
  linuxGetMediaStreamCapabilities,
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
  closeWindow,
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
