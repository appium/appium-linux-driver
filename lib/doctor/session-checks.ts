import os from 'node:os';
import path from 'node:path';

import type {AppiumLogger, DoctorCheckResult} from '@appium/types';
import {console as cliConsole, doctor} from 'appium/support.js';

import {HelperClient, HelperRequestError, resolveHelperPath} from '../helper/index.js';
import {getModuleRoot} from '../utils/index.js';
import {systemProbe} from './probe.js';
import type {Probe} from './probe.js';
import {OptionalSessionCheck} from './session-check.js';

/** The directory name and the id of the extension of the driver in GNOME Shell */
const EXTENSION_UUID = 'windows@linux-driver.appium.io';
const BUNDLED_EXTENSION = path.join(getModuleRoot(), 'native', 'shell-extension');
const GNOME_INPUT = 45;
const KWIN_ALL_FEATURES = 6;
/** The first KWin that types any character: 6.6, whose betas are tagged 6.5.90 (the helper uses the same) */
const KWIN_ANY_CHARACTER = [6, 5, 90];
const INSTALL_EXTENSION = 'appium driver run linux install-gnome-extension';
/** A request that takes longer than this on a working compositor means that it is stuck */
const CHANNEL_TIMEOUT_MS = 10_000;

// Appium runs the checks in the order of the export names of this module, which is why they are named as they are:
// the compositor, the environment, GNOME, and last the channels, which show the result of all of them.

/** Reads the version of the compositor of the session, and tells what the driver can do with it */
export class OptionalCompositorCheck extends OptionalSessionCheck {
  constructor(
    probe: Probe = systemProbe,
    private readonly bundledDirectory = BUNDLED_EXTENSION,
  ) {
    super(probe);
  }

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    const desktop = this.probe.env.XDG_CURRENT_DESKTOP ?? '';
    const found: Verdict[] = [];
    const missing: string[] = [];
    // A headless session has no desktop name, so then both are looked for
    if (!desktop || /gnome/i.test(desktop)) {
      const version = parseGnomeShellVersion(await this.probe.run('gnome-shell', ['--version']));
      if (version) {
        found.push(describeGnome(version, await readShellVersions(this.probe, this.bundledDirectory)));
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
      const named = desktop ? ` for the desktop '${desktop}'` : '';
      return doctor.nokOptional(
        `No supported compositor was found${named}${missing.length > 0 ? `: ${missing.join('; ')}` : ''}. ` +
          'The driver needs GNOME (Mutter) or KDE (KWin) for input, window and screenshot features',
      );
    }
    const text = found.map((f) => f.text).join('; ');
    return found.every((f) => f.supported) ? doctor.okOptional(text) : doctor.nokOptional(text);
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return (
      'Install or update GNOME Shell (45 or newer for input, a version that the window extension lists for the ' +
      'rest) or KDE Plasma 6 (KWin 6.6 types any character); the packages of your distribution name them gnome-shell ' +
      'and kwin-wayland'
    );
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalCompositorCheck = new OptionalCompositorCheck();

/** Checks the variables and directories that the helper and the KWin scripts need */
export class OptionalEnvironmentCheck extends OptionalSessionCheck {
  /** Runs the check */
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

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return (
      'Start Appium from the desktop session, or under dbus-run-session with XDG_RUNTIME_DIR set to a directory ' +
      'that you own (mode 0700) when using a headless compositor'
    );
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalEnvironmentCheck = new OptionalEnvironmentCheck();

/** Checks that the extension of the driver is installed, as the bundled one, enabled and listed for the shell */
export class OptionalGnomeExtensionCheck extends OptionalSessionCheck {
  constructor(
    probe: Probe = systemProbe,
    private readonly bundledDirectory = BUNDLED_EXTENSION,
  ) {
    super(probe);
  }

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    if (!(await this.isGnome())) {
      return doctor.okOptional('Skipped: the session is not GNOME');
    }
    const installed = await this.readInstalled();
    if (installed === null) {
      return doctor.nokOptional(
        'The GNOME Shell extension of the driver is not installed; windows, screenshots and the clipboard need it',
      );
    }
    const bundled = await this.probe.readText(path.join(this.bundledDirectory, 'extension.js'));
    if (bundled !== null && installed !== bundled) {
      return doctor.nokOptional(
        'The installed GNOME Shell extension differs from the one of the driver; install it again to get the current one',
      );
    }
    const shell = parseGnomeShellVersion(await this.probe.run('gnome-shell', ['--version']));
    const listed = await readShellVersions(this.probe, this.bundledDirectory);
    if (shell && listed && !listed.includes(shell)) {
      return doctor.nokOptional(
        `GNOME Shell ${shell} does not load the extension: it lists only the versions ${listed.join(', ')}`,
      );
    }
    const [enabled, disabled] = await Promise.all([
      this.probe.run('gsettings', ['get', 'org.gnome.shell', 'enabled-extensions']),
      this.probe.run('gsettings', ['get', 'org.gnome.shell', 'disable-user-extensions']),
    ]);
    if (enabled === null) {
      return doctor.okOptional('The extension is installed; gsettings is not available to tell whether it is enabled');
    }
    if (!enabled.includes(`'${EXTENSION_UUID}'`)) {
      return doctor.nokOptional('The GNOME Shell extension of the driver is installed but not enabled');
    }
    if (disabled === 'true') {
      return doctor.nokOptional(
        'GNOME Shell has user extensions disabled (disable-user-extensions), so it does not load the extension',
      );
    }
    return doctor.okOptional(
      'The GNOME Shell extension of the driver is installed and enabled; the shell loads it when it starts',
    );
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return `Run ${cliConsole.styleText('bold', INSTALL_EXTENSION)}, then log out and in again: GNOME Shell loads extensions only when it starts`;
  }

  /** @returns The `extension.js` of the first installation, the one of the user or a system-wide one; null if none */
  private async readInstalled(): Promise<string | null> {
    const {XDG_DATA_HOME: data, HOME: home, XDG_DATA_DIRS: dirs} = this.probe.env;
    const roots = [
      data || path.join(home || os.homedir(), '.local', 'share'),
      ...(dirs || '/usr/local/share:/usr/share').split(':').filter(Boolean),
    ];
    for (const root of roots) {
      const found = await this.probe.readText(
        path.join(root, 'gnome-shell', 'extensions', EXTENSION_UUID, 'extension.js'),
      );
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalGnomeExtensionCheck = new OptionalGnomeExtensionCheck();

/** Reports the settings of GNOME that get in the way of an unattended session; they are normal for a desktop */
export class OptionalGnomeSessionCheck extends OptionalSessionCheck {
  /** Runs the check; it never fails, since the settings are normal on a desktop, and says what to do in its message */
  async diagnose(): Promise<DoctorCheckResult> {
    if (!(await this.isGnome())) {
      return doctor.okOptional('Skipped: the session is not GNOME');
    }
    const read = async (key: string) => await this.probe.run('gsettings', ['get', 'org.gnome.desktop.interface', key]);
    const [corners, animations] = await Promise.all([read('enable-hot-corners'), read('enable-animations')]);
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

  /** @returns What to do; the doctor shows it only for a failure, so it is here for completeness */
  async fix(): Promise<string> {
    return 'Run `appium driver run linux configure-gnome-session` in the session that is meant for automation';
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalGnomeSessionCheck = new OptionalGnomeSessionCheck();

/** What a helper request answers; the part that the channel check reads */
export interface ChannelHelper {
  readonly running: boolean;
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  stop(): Promise<void>;
}

/**
 * Asks the helper for each channel to the compositor, which tells what works end to end in this session. It reads the
 * clipboard (without showing it), takes a one-pixel screenshot and opens the input channel of the compositor.
 */
export class OptionalSessionChannelsCheck extends OptionalSessionCheck {
  constructor(
    probe: Probe = systemProbe,
    private readonly startHelper: (log: AppiumLogger) => ChannelHelper | null = (log) => {
      const helper = resolveHelperPath();
      return helper ? HelperClient.start(helper, log) : null;
    },
    private readonly timeoutMs = CHANNEL_TIMEOUT_MS,
  ) {
    super(probe);
  }

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    const helper = this.startHelper(this.log);
    if (!helper) {
      return doctor.okOptional('Skipped: there is no native helper to ask');
    }
    if (!helper.running) {
      await helper.stop();
      return doctor.nokOptional('The native helper did not start, so the channels were not asked');
    }
    const works: string[] = [];
    const fails: string[] = [];
    try {
      for (const {name, method, params} of CHANNELS) {
        if (!helper.running) {
          fails.push(`${name}: skipped, the helper stopped`);
          continue;
        }
        try {
          const answer = await this.ask(helper, method, params);
          works.push(`${name} (${answer?.backend ?? 'ok'})`);
        } catch (e) {
          fails.push(`${name}: ${describeFailure(e)}`);
          if (!(e instanceof HelperRequestError)) {
            // The helper did not start, died or did not answer: the rest would only repeat it
            await helper.stop();
          }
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

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return (
      'Run Appium in the desktop session that the apps run in. On GNOME install the extension with ' +
      `${cliConsole.styleText('bold', INSTALL_EXTENSION)} and log out and in; see the guides of the driver for the rest`
    );
  }

  private async ask(
    helper: ChannelHelper,
    method: string,
    params: Record<string, unknown>,
  ): Promise<{backend?: string}> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        helper.request<{backend?: string}>(method, params),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer in ${this.timeoutMs / 1000} s`)), this.timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalSessionChannelsCheck = new OptionalSessionChannelsCheck();

/** @returns The major version of a `gnome-shell --version` output such as `GNOME Shell 50.1`, or null */
export function parseGnomeShellVersion(output: string | null): number | null {
  const major = /GNOME Shell (\d+)/.exec(output ?? '')?.[1];
  return major ? Number(major) : null;
}

/** @returns The version of a `kwin_wayland --version` output such as `kwin 6.5.2` as [major, minor, patch], or null */
export function parseKWinVersion(output: string | undefined): [number, number, number] | null {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

/** The requests that show which compositor channel works: its name, the request and the parameters */
const CHANNELS: {name: string; method: string; params: Record<string, unknown>}[] = [
  {name: 'input', method: 'input.info', params: {}},
  {name: 'windows', method: 'window.list', params: {}},
  // A single pixel is enough to show that the compositor takes pictures
  {name: 'screenshots', method: 'capture.screenshot', params: {area: {x: 0, y: 0, width: 1, height: 1}}},
  {name: 'clipboard', method: 'clipboard.getText', params: {}},
];

/** What a compositor version means for the driver */
interface Verdict {
  text: string;
  /** Whether the driver has all of its features with this version */
  supported: boolean;
}

/** @returns The versions of GNOME Shell that the bundled extension lists, or null if its metadata cannot be read */
async function readShellVersions(probe: Probe, bundledDirectory: string): Promise<number[] | null> {
  try {
    const metadata = JSON.parse((await probe.readText(path.join(bundledDirectory, 'metadata.json'))) ?? '');
    const versions = (metadata['shell-version'] as unknown[]).map((v) => Number.parseInt(String(v), 10));
    return versions.every(Number.isInteger) ? versions : null;
  } catch {
    return null;
  }
}

function describeGnome(major: number, listed: number[] | null): Verdict {
  if (major < GNOME_INPUT) {
    return {text: `GNOME Shell ${major}: input needs ${GNOME_INPUT} or newer`, supported: false};
  }
  return !listed || listed.includes(major)
    ? {text: `GNOME Shell ${major}`, supported: true}
    : {
        text: `GNOME Shell ${major}: the window extension lists only ${listed.join(', ')}, so windows, screenshots and the clipboard are not available`,
        supported: false,
      };
}

function describeKWin(version: [number, number, number]): Verdict {
  const [major] = version;
  const name = `KWin ${version.join('.')}`;
  if (major < KWIN_ALL_FEATURES) {
    return {text: `${name}: the driver needs KWin ${KWIN_ALL_FEATURES} or newer`, supported: false};
  }
  const types = isNewer(version, KWIN_ANY_CHARACTER) ? 'any character' : 'only the characters of the layout';
  return {text: `${name} (types ${types})`, supported: true};
}

/** @returns Whether the version is the same as or newer than the other, compared part by part */
function isNewer(version: number[], other: number[]): boolean {
  for (let i = 0; i < other.length; i++) {
    if (version[i] !== other[i]) {
      return version[i] > other[i];
    }
  }
  return true;
}

function describeFailure(e: unknown): string {
  const message =
    e instanceof HelperRequestError ? e.message.replace(/ \(helper error -?\d+\)$/, '') : (e as Error).message;
  return message.length > 300 ? `${message.slice(0, 300)}...` : message;
}
