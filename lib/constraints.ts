import type {Constraints} from '@appium/types';

/** Capabilities of the driver (without the `appium:` prefix) */
export const LINUX_CONSTRAINTS = {
  /** Executable of the application under test, an absolute path or a name resolved through PATH; without it and `processId` the session starts without an application */
  appPath: {
    isString: true,
  },
  /** Arguments of the launched app. For Electron apps this must include `--force-renderer-accessibility` */
  arguments: {
    isArray: true,
  },
  /** Extra environment variables of the launched app */
  environment: {
    isObject: true,
  },
  /** Use a running instance of `appPath` instead of launching another one */
  noReset: {
    isBoolean: true,
  },
  /** Attach to an already running process instead of launching one */
  processId: {
    isNumber: true,
  },
  /** How long to wait for the app to show up on the AT-SPI bus, in milliseconds */
  launchTimeout: {
    isNumber: true,
  },
  /**
   * Milliseconds to wait after an AT-SPI action. Actions run asynchronously in the app's main loop,
   * so a state read right after a click can still show the old value
   */
  clickSettleDelay: {
    isNumber: true,
  },
  /** Search all windows even after `switchToWindow`; by default lookups are limited to the current window */
  searchAllWindows: {
    isBoolean: true,
  },
  /** Do not terminate the app when the session ends */
  skipAppKill: {
    isBoolean: true,
  },
  /** Make the web views of Chromium-based apps (Electron, Chrome, CEF) available as contexts */
  webviewEnabled: {
    isBoolean: true,
  },
  /** Debugging port of the app's web views; chosen by the driver if the app is started by it */
  webviewDevtoolsPort: {
    isNumber: true,
  },
  /** Path of the Chromedriver that drives the web views; takes priority over `chromedriverExecutableDir` */
  chromedriverExecutable: {
    isString: true,
  },
  /** Directory with Chromedriver executables to pick from, and where downloaded ones are stored */
  chromedriverExecutableDir: {
    isString: true,
  },
  /** Forward the BiDi connections to the Chromedriver of the selected web view (needs the `webSocketUrl` capability) */
  chromedriverForwardBiDi: {
    isBoolean: true,
  },
} as const satisfies Constraints;

/** Type of `LINUX_CONSTRAINTS` */
export type LinuxConstraints = typeof LINUX_CONSTRAINTS;

/** Default of the `launchTimeout` capability */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 20_000;
