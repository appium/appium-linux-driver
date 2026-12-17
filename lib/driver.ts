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

import {launchApp, listApplications, terminateApp, waitForApplication, waitForStableTree} from './atspi/app.js';
import type {AppInfo} from './atspi/app.js';
import {connectAtspi, enableAccessibility} from './atspi/transport.js';
import type {AtspiConnection, ObjectRef} from './atspi/transport.js';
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
import {DEFAULT_LAUNCH_TIMEOUT_MS, LINUX_CONSTRAINTS} from './constraints.js';
import type {LinuxConstraints} from './constraints.js';
import {ElementRegistry} from './element-registry.js';
import {executeMethodMap} from './execute-method-map.js';
import {log} from './logger.js';
import {newMethodMap} from './method-map.js';

type LinuxDriverOpts = DriverOpts<LinuxConstraints>;
type LinuxDriverCaps = DriverCaps<LinuxConstraints>;
type W3CLinuxDriverCaps = W3CDriverCaps<LinuxConstraints>;

export class LinuxDriver
  extends BaseDriver<LinuxConstraints, StringRecord>
  implements ExternalDriver<LinuxConstraints, string, StringRecord>
{
  static newMethodMap = newMethodMap;
  static executeMethodMap = executeMethodMap;

  /** Connection to the AT-SPI bus; set while a session is active */
  atspi: AtspiConnection | null = null;
  /** Root accessible of the automated application */
  appRef: ObjectRef | null = null;
  appInfo: AppInfo | null = null;
  elements = new ElementRegistry();

  private launched: ChildProcess | null = null;

  constructor(opts: InitialOpts = {} as InitialOpts) {
    super(opts);
    this.desiredCapConstraints = structuredClone(LINUX_CONSTRAINTS);
    this.locatorStrategies = ['xpath', 'id', 'accessibility id', 'name', 'class name'];
  }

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
      await this.deleteSession();
      throw e;
    }
    return [sessionId, caps];
  }

  override async deleteSession(): Promise<void> {
    const proc = this.launched;
    if (proc && !this.opts?.skipAppKill) {
      try {
        await terminateApp(proc);
      } catch (e) {
        log.warn(`Cannot terminate the application: ${(e as Error).message}`);
      }
    }
    this.atspi?.close();
    this.resetState();
    await super.deleteSession();
  }

  private async startSession(): Promise<void> {
    const {appPath, processId} = this.opts as LinuxDriverOpts;
    if (!appPath && !processId) {
      throw new errors.InvalidArgumentError(`Either 'appium:appPath' or 'appium:processId' must be provided`);
    }
    if (appPath && processId) {
      throw new errors.InvalidArgumentError(`'appium:appPath' and 'appium:processId' are mutually exclusive`);
    }
    const timeoutMs = (this.opts.launchTimeout as number | undefined) ?? DEFAULT_LAUNCH_TIMEOUT_MS;

    try {
      this.atspi = await connectAtspi();
    } catch (e) {
      throw new errors.SessionNotCreatedError((e as Error).message);
    }
    // Toolkits that check the flag at startup (Qt, Chromium) must see it before the app starts
    await enableAccessibility(this.atspi.session);

    let pid = processId as number | undefined;
    if (appPath) {
      log.info(`Launching '${appPath}'`);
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
      this.appInfo = await waitForApplication(this.atspi.a11y, pid as number, timeoutMs);
    } catch (e) {
      throw new errors.SessionNotCreatedError((e as Error).message);
    }
    this.appRef = this.appInfo.ref;
    const nodeCount = await waitForStableTree(this.atspi.a11y, this.appRef, timeoutMs);
    log.info(`Attached to '${this.appInfo.name}' (pid ${pid}); its accessibility tree has ${nodeCount} nodes`);
  }

  private resetState(): void {
    this.atspi = null;
    this.appRef = null;
    this.appInfo = null;
    this.launched = null;
    this.elements.clear();
  }

  /** Throws unless a session is active; narrows the nullable state for the commands */
  requireApp(): {atspi: AtspiConnection; appRef: ObjectRef} {
    if (!this.atspi || !this.appRef) {
      throw new errors.NoSuchDriverError('There is no active session');
    }
    return {atspi: this.atspi, appRef: this.appRef};
  }

  async listApplications(): Promise<AppInfo[]> {
    return await listApplications(this.requireApp().atspi.a11y);
  }
}

Object.assign(LinuxDriver.prototype, {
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
});
