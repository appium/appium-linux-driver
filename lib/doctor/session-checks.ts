import path from 'node:path';

import type {AppiumLogger, DoctorCheckResult} from '@appium/types';
import {console as cliConsole, doctor} from 'appium/support.js';

import {HelperClient, HelperRequestError, resolveHelperPath} from '../helper/index.js';
import {getModuleRoot} from '../utils/index.js';
import {systemProbe} from './probe.js';
import type {Probe} from './probe.js';
import {OptionalSessionCheck} from './session-check.js';

/** Checks the variables and directories that the helper and the KWin scripts need */
export class OptionalSessionEnvironmentCheck extends OptionalSessionCheck {
  async diagnose(): Promise<DoctorCheckResult> {
    const {env} = this.probe;
    const problems: string[] = [];
    const runtime = env.XDG_RUNTIME_DIR;
    if (!runtime) {
      problems.push('XDG_RUNTIME_DIR is not set');
    } else if (!(await this.probe.isWritableDirectory(runtime))) {
      problems.push(`XDG_RUNTIME_DIR '${runtime}' is not a directory that you may write to`);
    }
    // Without the variable the bus of a systemd session is at its usual place in the runtime directory
    const bus = env.DBUS_SESSION_BUS_ADDRESS;
    if (!bus && !(runtime && (await this.probe.exists(path.join(runtime, 'bus'))))) {
      problems.push('DBUS_SESSION_BUS_ADDRESS is not set and there is no session bus in XDG_RUNTIME_DIR');
    }
    if (problems.length > 0) {
      return doctor.nokOptional(`${problems.join('; ')}. The native helper needs both`);
    }
    return doctor.okOptional(`The session bus and the runtime directory '${runtime}' are available`);
  }

  async fix(): Promise<string> {
    return (
      'Start Appium from the desktop session, or under dbus-run-session with XDG_RUNTIME_DIR set to a directory ' +
      'that you own (mode 0700) when using a headless compositor'
    );
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalSessionEnvironmentCheck = new OptionalSessionEnvironmentCheck();

/** Reads the version of the compositor of the session, and tells what the driver can do with it */
export class OptionalCompositorCheck extends OptionalSessionCheck {
  async diagnose(): Promise<DoctorCheckResult> {
    const desktop = this.probe.env.XDG_CURRENT_DESKTOP ?? '';
    const found: Verdict[] = [];
    const missing: string[] = [];
    // A headless session has no desktop name, so then both are looked for
    if (!desktop || /gnome/i.test(desktop)) {
      const version = parseGnomeShellVersion(await this.probe.run('gnome-shell', ['--version']));
      if (version) {
        found.push(describeGnome(version));
      } else {
        missing.push('GNOME Shell was not found');
      }
    }
    if (!desktop || /kde|plasma/i.test(desktop)) {
      const version = parseKWinVersion((await this.probe.run('kwin_wayland', ['--version'])) ?? undefined);
      if (version) {
        found.push(describeKWin(version));
      } else {
        missing.push('KWin (kwin_wayland) was not found');
      }
    }
    if (found.length === 0) {
      return doctor.nokOptional(
        `No supported compositor was found${desktop ? ` for the desktop '${desktop}'` : ''}: ${missing.join('; ')}. ` +
          'The driver needs GNOME (Mutter) or KDE (KWin) for input, window and screenshot features',
      );
    }
    const text = found.map((f) => f.text).join('; ');
    return found.every((f) => f.supported) ? doctor.okOptional(text) : doctor.nokOptional(text);
  }

  async fix(): Promise<string> {
    return (
      'Install or update GNOME Shell 50 (the window extension needs it; input needs 45) or KDE Plasma 6 ' +
      '(KWin 6.6 types any character); the packages of your distribution name them gnome-shell and kwin-wayland'
    );
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalCompositorCheck = new OptionalCompositorCheck();

/** @returns The major version of a `gnome-shell --version` output such as `GNOME Shell 50.1`, or null */
export function parseGnomeShellVersion(output: string | null): number | null {
  const major = /GNOME Shell (\d+)/.exec(output ?? '')?.[1];
  return major ? Number(major) : null;
}

/** @returns The major and minor version of a `kwin_wayland --version` output such as `kwin 6.5.2`, or null */
export function parseKWinVersion(output: string | undefined): [number, number] | null {
  const match = /(\d+)\.(\d+)/.exec(output ?? '');
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/** Asks the helper for each channel to the compositor, which tells what works end to end in this session */
export class OptionalChannelsCheck extends OptionalSessionCheck {
  constructor(
    probe: Probe = systemProbe,
    private readonly startHelper: (log: AppiumLogger) => ChannelHelper | null = (log) => {
      const helper = resolveHelperPath();
      return helper ? HelperClient.start(helper, log) : null;
    },
  ) {
    super(probe);
  }

  async diagnose(): Promise<DoctorCheckResult> {
    const helper = this.startHelper(this.log);
    if (!helper) {
      return doctor.okOptional('Skipped: there is no native helper to ask');
    }
    const works: string[] = [];
    const fails: string[] = [];
    try {
      for (const {name, method, params} of CHANNELS) {
        try {
          const answer = await helper.request<{backend?: string}>(method, params);
          works.push(`${name} (${answer?.backend ?? 'ok'})`);
        } catch (e) {
          fails.push(`${name}: ${describeFailure(e)}`);
        }
      }
    } finally {
      await helper.stop();
    }
    const summary = `Working: ${works.join(', ') || 'none'}`;
    return fails.length === 0
      ? doctor.okOptional(summary)
      : doctor.nokOptional(`${summary}. Not working: ${fails.join('; ')}`);
  }

  async fix(): Promise<string> {
    return (
      'Run Appium in the desktop session that the apps run in. On GNOME install the extension with ' +
      `${cliConsole.styleText('bold', INSTALL_EXTENSION)} and log out and in; see the guides of the driver for the rest`
    );
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalChannelsCheck = new OptionalChannelsCheck();

/** Checks that the extension of the driver is installed, up to date and enabled in GNOME Shell */
export class OptionalGnomeExtensionCheck extends OptionalSessionCheck {
  constructor(
    probe: Probe = systemProbe,
    private readonly bundledDirectory = path.join(getModuleRoot(), 'native', 'shell-extension'),
  ) {
    super(probe);
  }

  async diagnose(): Promise<DoctorCheckResult> {
    if (!(await this.isGnome())) {
      return doctor.okOptional('Skipped: the session is not GNOME');
    }
    const installed = await this.probe.readText(
      path.join(this.getExtensionsDirectory(), EXTENSION_UUID, 'extension.js'),
    );
    if (installed === null) {
      return doctor.nokOptional(
        `The GNOME Shell extension of the driver is not installed; windows, screenshots and the clipboard need it`,
      );
    }
    const bundled = await this.probe.readText(path.join(this.bundledDirectory, 'extension.js'));
    if (bundled !== null && installed !== bundled) {
      return doctor.nokOptional(
        'The installed GNOME Shell extension is older than the one of the driver; install it again',
      );
    }
    const enabled = await this.probe.run('gsettings', ['get', 'org.gnome.shell', 'enabled-extensions']);
    if (enabled === null) {
      return doctor.okOptional('The extension is installed; gsettings is not available to tell whether it is enabled');
    }
    if (!enabled.includes(`'${EXTENSION_UUID}'`)) {
      return doctor.nokOptional('The GNOME Shell extension of the driver is installed but not enabled');
    }
    if ((await this.probe.run('gsettings', ['get', 'org.gnome.shell', 'disable-user-extensions'])) === 'true') {
      return doctor.nokOptional(
        'GNOME Shell has user extensions disabled (disable-user-extensions), so it does not load the extension',
      );
    }
    return doctor.okOptional(
      'The GNOME Shell extension of the driver is installed and enabled; the shell loads it when it starts',
    );
  }

  async fix(): Promise<string> {
    return `Run ${cliConsole.styleText('bold', INSTALL_EXTENSION)}, then log out and in again: GNOME Shell loads extensions only when it starts`;
  }

  private getExtensionsDirectory(): string {
    const {XDG_DATA_HOME: data, HOME: home} = this.probe.env;
    return path.join(data || path.join(home ?? '', '.local', 'share'), 'gnome-shell', 'extensions');
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalGnomeExtensionCheck = new OptionalGnomeExtensionCheck();

/** Reports the settings of GNOME that get in the way of an unattended session; they are normal for a desktop */
export class OptionalGnomeSessionCheck extends OptionalSessionCheck {
  async diagnose(): Promise<DoctorCheckResult> {
    if (!(await this.isGnome())) {
      return doctor.okOptional('Skipped: the session is not GNOME');
    }
    const read = async (key: string) => await this.probe.run('gsettings', ['get', 'org.gnome.desktop.interface', key]);
    const [corners, animations] = [await read('enable-hot-corners'), await read('enable-animations')];
    if (corners === null || animations === null) {
      return doctor.okOptional('The settings of GNOME cannot be read (gsettings is not available)');
    }
    const hint =
      corners === 'true' || animations === 'true'
        ? '. For a session that nobody sits at, run `appium driver run linux configure-gnome-session`: a first click can be lost to the hot corner'
        : '';
    return doctor.okOptional(
      `Hot corners: ${corners === 'true' ? 'on' : 'off'}; animations: ${animations === 'true' ? 'on' : 'off'}${hint}`,
    );
  }

  async fix(): Promise<string> {
    return 'Run `appium driver run linux configure-gnome-session` in the session that is meant for automation';
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalGnomeSessionCheck = new OptionalGnomeSessionCheck();

/** The directory name and the id of the extension of the driver in GNOME Shell */
const EXTENSION_UUID = 'windows@linux-driver.appium.io';
const GNOME_ALL_FEATURES = 50;
const GNOME_INPUT = 45;
const KWIN_ALL_FEATURES = 6;
const KWIN_ANY_CHARACTER: [number, number] = [6, 6];
const INSTALL_EXTENSION = 'appium driver run linux install-gnome-extension';

/** What a compositor version means for the driver */
interface Verdict {
  text: string;
  /** Whether the driver has all of its features with this version */
  supported: boolean;
}

function describeGnome(major: number): Verdict {
  if (major < GNOME_INPUT) {
    return {text: `GNOME Shell ${major}: input needs 45 or newer`, supported: false};
  }
  return major === GNOME_ALL_FEATURES
    ? {text: `GNOME Shell ${major}`, supported: true}
    : {
        text: `GNOME Shell ${major}: the window extension supports only ${GNOME_ALL_FEATURES}, so windows, screenshots and the clipboard are not available`,
        supported: false,
      };
}

function describeKWin([major, minor]: [number, number]): Verdict {
  if (major < KWIN_ALL_FEATURES) {
    return {text: `KWin ${major}.${minor}: the driver needs KWin ${KWIN_ALL_FEATURES} or newer`, supported: false};
  }
  const [anyMajor, anyMinor] = KWIN_ANY_CHARACTER;
  const types =
    major > anyMajor || (major === anyMajor && minor >= anyMinor)
      ? 'any character'
      : 'only the characters of the layout';
  return {text: `KWin ${major}.${minor} (types ${types})`, supported: true};
}

/** What a helper request answers; the part that the channel check reads */
interface ChannelHelper {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  stop(): Promise<void>;
}

/** The requests that show which compositor channel works: the name, the request and what to read from the answer */
const CHANNELS: {name: string; method: string; params: Record<string, unknown>}[] = [
  {name: 'input', method: 'input.info', params: {}},
  {name: 'windows', method: 'window.list', params: {}},
  // A single pixel is enough to show that the compositor takes pictures
  {name: 'screenshots', method: 'capture.screenshot', params: {area: {x: 0, y: 0, width: 1, height: 1}}},
  {name: 'clipboard', method: 'clipboard.getText', params: {}},
];

function describeFailure(e: unknown): string {
  const message =
    e instanceof HelperRequestError ? e.message.replace(/ \(helper error -?\d+\)$/, '') : (e as Error).message;
  return message.length > 300 ? `${message.slice(0, 300)}...` : message;
}
