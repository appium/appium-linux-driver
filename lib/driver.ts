import type {ChildProcess} from 'node:child_process';

import type {
  DefaultCreateSessionResult,
  DriverCaps,
  DriverOpts,
  ExternalDriver,
  InitialOpts,
  StringRecord,
  W3CDriverCaps,
} from '@appium/types';
import {BaseDriver, errors} from 'appium/driver.js';

import {AtspiSession, SUPPORTED_STRATEGIES, WindowGoneError, launchApp, terminateApp} from './atspi/index.js';
import type {AppInfo, ObjectRef} from './atspi/index.js';
import {performActions, releaseActions} from './commands/actions.js';
import {linuxListApplications} from './commands/applications.js';
import {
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
import {getPageSource} from './commands/source.js';
import {getWindowHandle, getWindowHandles, getWindowRect, setWindow} from './commands/window.js';
import {DEFAULT_LAUNCH_TIMEOUT_MS, LINUX_CONSTRAINTS} from './constraints.js';
import type {LinuxConstraints} from './constraints.js';
import {ElementRegistry} from './element-registry.js';
import {executeMethodMap} from './execute-method-map.js';
import {HelperClient, resolveHelperPath} from './helper/client.js';
import {HelperInput} from './helper/input.js';
import type {HelperRequester} from './helper/input.js';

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
  /** @internal Root accessible of the automated application */
  appRef: ObjectRef | null = null;
  /** @internal Window selected with `setWindow`; null until then, which means all windows */
  currentWindowRef: ObjectRef | null = null;
  /** @internal */
  elements = new ElementRegistry();
  /** @internal The native helper, started by the first command that needs it; tests may set a stand-in */
  helper: (HelperRequester & {readonly running: boolean; stop(): Promise<void>}) | null = null;

  private appInfo: AppInfo | null = null;
  private launched: ChildProcess | null = null;

  /** @param opts - Initial driver options, as passed by the Appium server */
  constructor(opts: InitialOpts = {} as InitialOpts) {
    super(opts);
    this.desiredCapConstraints = structuredClone(LINUX_CONSTRAINTS);
    this.locatorStrategies = [...SUPPORTED_STRATEGIES];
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

  /** Terminates the launched app (unless `skipAppKill` is set), closes the AT-SPI connection and clears the state */
  override async deleteSession(): Promise<void> {
    const proc = this.launched;
    if (proc && !this.opts?.skipAppKill) {
      try {
        await terminateApp(proc);
      } catch (e) {
        this.log.warn(`Cannot terminate the application: ${(e as Error).message}`);
      }
    }
    await this.stopHelper();
    this.atspi?.close();
    this.resetState();
    await super.deleteSession();
  }

  /**
   * Narrows the nullable session state for the commands.
   *
   * @returns The AT-SPI connection and the root accessible of the app
   * @throws {errors.NoSuchDriverError} If there is no active session
   */
  requireApp(): {atspi: AtspiSession; appRef: ObjectRef} {
    if (!this.atspi || !this.appRef) {
      throw new errors.NoSuchDriverError('There is no active session');
    }
    return {atspi: this.atspi, appRef: this.appRef};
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

  /**
   * Keyboard input through the native helper, which is started on first use and again after it died.
   *
   * @throws {errors.UnsupportedOperationError} If the helper is not installed
   */
  getInput(): HelperInput {
    if (!this.helper?.running) {
      const path = resolveHelperPath((this.cliArgs as {helperPath?: string}).helperPath);
      if (!path) {
        throw new errors.UnsupportedOperationError(
          'The native helper is not installed, which input without AT-SPI needs. Build it with `appium driver doctor linux`',
        );
      }
      this.log.info(`Starting the native helper '${path}'`);
      this.helper = HelperClient.start(path, this.log);
    }
    return new HelperInput(this.helper);
  }

  /** @returns Applications that are registered with the AT-SPI registry */
  async listApplications(): Promise<AppInfo[]> {
    return await this.requireApp().atspi.listApplications();
  }

  private async startSession(): Promise<void> {
    const {appPath, processId} = this.opts as LinuxDriverOpts;
    if (!appPath && !processId) {
      throw new errors.InvalidArgumentError(`Either 'appium:appPath' or 'appium:processId' must be provided`);
    }
    if (appPath && processId) {
      throw new errors.InvalidArgumentError(`'appium:appPath' and 'appium:processId' are mutually exclusive`);
    }
    const args = this.opts.arguments as unknown[] | undefined;
    if (args?.some((a) => typeof a !== 'string')) {
      throw new errors.InvalidArgumentError(`'appium:arguments' must be an array of strings`);
    }
    const env = this.opts.environment as Record<string, unknown> | undefined;
    if (env && Object.values(env).some((v) => typeof v !== 'string')) {
      throw new errors.InvalidArgumentError(`'appium:environment' must map names to string values`);
    }
    const timeoutMs = (this.opts.launchTimeout as number | undefined) ?? DEFAULT_LAUNCH_TIMEOUT_MS;

    try {
      this.atspi = await AtspiSession.connect();
    } catch (e) {
      throw new errors.SessionNotCreatedError((e as Error).message);
    }
    // Toolkits that check the flag at startup (Qt, Chromium) must see it before the app starts
    await this.atspi.enableAccessibility();

    let pid = processId as number | undefined;
    if (appPath) {
      this.log.info(`Launching '${appPath}'`);
      this.launched = launchApp({
        command: appPath,
        args: (this.opts.arguments as string[] | undefined) ?? [],
        env: (this.opts.environment as Record<string, string> | undefined) ?? {},
      });
      await new Promise<void>((resolve, reject) => {
        this.launched?.once('spawn', resolve);
        this.launched?.once('error', (e) =>
          reject(new errors.SessionNotCreatedError(`Cannot start '${appPath}': ${e.message}`)),
        );
      });
      pid = this.launched.pid;
    }
    try {
      this.appInfo = await this.atspi.waitForApplication(pid as number, timeoutMs);
    } catch (e) {
      throw new errors.SessionNotCreatedError((e as Error).message);
    }
    this.appRef = this.appInfo.ref;
    const nodeCount = await this.atspi.waitForStableTree(this.appRef, timeoutMs);
    this.log.info(`Attached to '${this.appInfo.name}' (pid ${pid}); its accessibility tree has ${nodeCount} nodes`);
  }

  private async stopHelper(): Promise<void> {
    const helper = this.helper;
    this.helper = null;
    if (!helper?.running) {
      return;
    }
    try {
      // The keys that a sequence holds must not stay pressed in the compositor
      await new HelperInput(helper).releaseAll();
    } catch (e) {
      this.log.debug(`Cannot release the held keys: ${(e as Error).message}`);
    }
    await helper.stop();
  }

  private resetState(): void {
    this.atspi = null;
    this.appRef = null;
    this.appInfo = null;
    this.currentWindowRef = null;
    this.launched = null;
    this.elements.clear();
  }
}

Object.assign(LinuxDriver.prototype, {
  // actions
  performActions,
  releaseActions,
  // applications
  linuxListApplications,
  // element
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
  // source
  getPageSource,
  // window
  getWindowHandle,
  getWindowHandles,
  getWindowRect,
  setWindow,
});
