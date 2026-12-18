import os from 'node:os';
import path from 'node:path';

import type {AppiumLogger, DoctorCheckResult} from '@appium/types';
import {console as cliConsole, doctor} from 'appium/support.js';

import {HelperClient, HelperRequestError, resolveHelperPath} from '../helper/index.js';
import {getModuleRoot} from '../utils/index.js';
import {isListedByKde, parseCommaList, parseDesktopEntry, parseExecProgram} from './desktop-file.js';
import {systemProbe} from './probe.js';
import type {Probe} from './probe.js';
import {OptionalSessionCheck} from './session-check.js';
import {isSameOrNewer, parseGnomeShellVersion, parseKWinVersion, parseShellVersions} from './versions.js';

/** The directory name and the id of the extension of the driver in GNOME Shell */
const EXTENSION_UUID = 'windows@linux-driver.appium.io';
const BUNDLED_EXTENSION = path.join(getModuleRoot(), 'native', 'shell-extension');
const GNOME_INPUT = 45;
const KWIN_ALL_FEATURES = 6;
/** The first KWin that types any character: 6.6, whose betas are tagged 6.5.90 (the helper uses the same) */
const KWIN_ANY_CHARACTER = [6, 5, 90];
/** The first KWin whose `fake_input` takes a keysym (version 6), though it only types those of the layout */
const KWIN_LAYOUT_CHARACTERS = [6, 5, 0];
const CONFIGURE_GNOME = 'appium driver run linux configure-gnome-session';
const CONFIGURE_KDE = 'appium driver run linux configure-kde-session';
/** The first KWin that gives screenshots to every client and restricts input only for sandboxed ones: 6.8's betas */
const KWIN_UNRESTRICTED = [6, 7, 90];
/** What the desktop file of the helper has to ask for, as `configure-kde-session` writes it */
const KDE_GRANTS = {
  'X-KDE-DBUS-Restricted-Interfaces': 'org.kde.KWin.ScreenShot2',
  'X-KDE-Wayland-Interfaces': 'org_kde_kwin_fake_input',
};
/** Above the longest that the helper itself waits for the compositor (20 s), so that its own error comes first */
const CHANNEL_TIMEOUT_MS = 25_000;

// Appium runs the checks in the order of the export names of this module, which is why they are named as they are:
// the compositor, the environment, GNOME, KDE, and last the channels, which show the result of all of them.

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
      const version = parseKWinVersion(await this.probe.run('kwin_wayland', ['--version']));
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
    // The versions are those of the installed programs; the helper goes by the running one, which an upgrade without a
    // new login leaves older
    return found.every((f) => f.supported)
      ? doctor.okOptional(text)
      : doctor.nokOptional(
          `${text}. These are the installed programs; the running ones are older until you log in again after an upgrade`,
        );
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
    const directory = await this.findInstalled();
    if (directory === null) {
      return doctor.nokOptional(
        'The GNOME Shell extension of the driver is not installed; windows, screenshots and the clipboard need it',
      );
    }
    // The shell reads the metadata of the installed copy, so that is the one that decides which versions it loads
    const differs = async (file: string) => {
      const bundled = await this.probe.readText(path.join(this.bundledDirectory, file));
      return bundled !== null && bundled !== (await this.probe.readText(path.join(directory, file)));
    };
    if ((await differs('extension.js')) || (await differs('metadata.json'))) {
      return doctor.nokOptional(
        'The installed GNOME Shell extension differs from the one of the driver; install it again to get the current one',
      );
    }
    const shell = parseGnomeShellVersion(await this.probe.run('gnome-shell', ['--version']));
    const listed = await readShellVersions(this.probe, directory);
    if (shell && listed && !listed.includes(shell)) {
      return doctor.nokOptional(
        `GNOME Shell ${shell} does not load the extension: it lists only the versions ${listed.join(', ')}`,
      );
    }
    const [enabled, off, disabled] = await Promise.all(
      ['enabled-extensions', 'disable-user-extensions', 'disabled-extensions'].map(
        async (key) => await this.probe.run('gsettings', ['get', 'org.gnome.shell', key]),
      ),
    );
    if (enabled === null) {
      return doctor.okOptional('The extension is installed; gsettings is not available to tell whether it is enabled');
    }
    if (!enabled.includes(`'${EXTENSION_UUID}'`)) {
      return doctor.nokOptional('The GNOME Shell extension of the driver is installed but not enabled');
    }
    // The shell drops what this list names, whatever the list of the enabled ones says
    if (disabled?.includes(`'${EXTENSION_UUID}'`)) {
      return doctor.nokOptional('The GNOME Shell extension of the driver is turned off (disabled-extensions)');
    }
    if (off === 'true') {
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
    return (
      `Run ${cliConsole.styleText('bold', CONFIGURE_GNOME)}, then log out and in again: GNOME Shell loads extensions ` +
      'only when it starts. It installs and enables the extension, with which any program on the session bus can read ' +
      'and move windows, take screenshots and use the clipboard, and it switches off hot corners and animations too; ' +
      `${cliConsole.styleText('bold', '-- --keep-settings')} leaves those alone`
    );
  }

  /** @returns The directory of the first installation, the one of the user or a system-wide one; null if none */
  private async findInstalled(): Promise<string | null> {
    const {XDG_DATA_HOME: data, HOME: home, XDG_DATA_DIRS: dirs} = this.probe.env;
    const roots = [
      data || path.join(home || os.homedir(), '.local', 'share'),
      ...(dirs || '/usr/local/share:/usr/share').split(':').filter(Boolean),
    ];
    for (const root of roots) {
      const directory = path.join(root, 'gnome-shell', 'extensions', EXTENSION_UUID);
      if (await this.probe.exists(path.join(directory, 'extension.js'))) {
        return directory;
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
        ? '. For a session that nobody sits at, run `appium driver run linux configure-gnome-session -- --keep-extension`: a first click can be lost to the hot corner'
        : '';
    return doctor.okOptional(
      `Hot corners: ${corners === 'true' ? 'on' : 'off'}; animations: ${animations === 'true' ? 'on' : 'off'}${hint}`,
    );
  }

  /** @returns What to do; the doctor shows it only for a failure, so it is here for completeness */
  async fix(): Promise<string> {
    return (
      'Run `appium driver run linux configure-gnome-session -- --keep-extension` in the session that is meant for ' +
      'automation; without the option it installs and enables the window extension as well'
    );
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalGnomeSessionCheck = new OptionalGnomeSessionCheck();

/** Checks that KWin trusts the helper with screenshots and input, which it does up to 6.7 only through a desktop file */
export class OptionalKdeAuthorizationCheck extends OptionalSessionCheck {
  constructor(
    probe: Probe = systemProbe,
    private readonly findHelper: () => string | null = resolveHelperPath,
  ) {
    super(probe);
  }

  /** Runs the check; it only reads, and says what to run when no desktop file authorizes the helper */
  async diagnose(): Promise<DoctorCheckResult> {
    if (!(await this.isKde())) {
      return doctor.okOptional('Skipped: the session is not KDE');
    }
    const {env} = this.probe;
    // KWin reads its own environment, which the doctor cannot see: this is only what the doctor's environment holds
    if (env.KWIN_WAYLAND_NO_PERMISSION_CHECKS === '1' && env.KWIN_SCREENSHOT_NO_PERMISSION_CHECKS === '1') {
      return doctor.okOptional(
        'KWIN_WAYLAND_NO_PERMISSION_CHECKS and KWIN_SCREENSHOT_NO_PERMISSION_CHECKS are set here; a KWin that was ' +
          'started with them too, as in a session for tests, needs no desktop file for the helper',
      );
    }
    const version = parseKWinVersion(await this.probe.run('kwin_wayland', ['--version']));
    if (!version) {
      return doctor.okOptional(
        'Skipped: the version of KWin is not known (see the compositor check), so it is not known whether it needs a ' +
          'desktop file for the helper',
      );
    }
    if (isSameOrNewer(version, KWIN_UNRESTRICTED)) {
      return doctor.okOptional('KWin 6.7.90 (a beta of 6.8) and newer need no desktop file for the helper');
    }
    const helper = this.findHelper();
    const resolved = helper ? await this.probe.resolveRealPath(helper) : null;
    if (!resolved) {
      return doctor.okOptional('Skipped: there is no native helper to authorize (see the native helper check)');
    }
    const entries = await this.findEntries(resolved);
    if (entries.length === 0) {
      return doctor.nokOptional(
        `KWin gives the helper no screenshots and no input: no desktop file in the applications directories runs the helper at '${resolved}'`,
      );
    }
    const problems = entries.flatMap(({file, entry}) =>
      Object.entries(KDE_GRANTS)
        .filter(([key, value]) => !parseCommaList(entry[key]).includes(value))
        .map(([key, value]) => `'${file}' does not list ${value} in ${key}`),
    );
    // KWin takes the first desktop file that runs the program, and which one that is depends on its service cache
    return problems.length > 0
      ? doctor.nokOptional(`KWin gives the helper no screenshots or input: ${problems.join('; ')}`)
      : doctor.okOptional(
          `The desktop file ${entries.map(({file}) => `'${file}'`).join(', ')} lets KWin give the helper screenshots and input`,
        );
  }

  /** @returns What the user should do; the desktop file belongs to the user, so the doctor leaves it to them */
  async fix(): Promise<string> {
    return (
      `Run ${cliConsole.styleText('bold', CONFIGURE_KDE)} in the session; it writes the desktop file for the helper ` +
      `(${cliConsole.styleText('bold', '-- --restore')} removes it again). Every program that runs the helper gets the trust`
    );
  }
  /** The desktop files that KDE lists as applications and that run the helper, as KWin finds them */
  private async findEntries(helper: string): Promise<{file: string; entry: Record<string, string>}[]> {
    const desktops = (this.probe.env.XDG_CURRENT_DESKTOP || 'KDE').split(':');
    const found: {file: string; entry: Record<string, string>}[] = [];
    for (const directory of this.getApplicationDirectories()) {
      for (const file of await this.probe.findDesktopFiles(directory)) {
        const entry = parseDesktopEntry(await this.probe.readText(file));
        const program = parseExecProgram(entry.Exec);
        // A relative program is matched against the working directory of KWin, which no one controls
        if (
          program &&
          path.isAbsolute(program) &&
          isListedByKde(entry, desktops) &&
          (await this.probe.resolveRealPath(program)) === helper &&
          (!entry.TryExec || (await this.hasProgram(entry.TryExec)))
        ) {
          found.push({file, entry});
        }
      }
    }
    return found;
  }

  /** The `applications` directories of the user and of `XDG_DATA_DIRS`; the specification ignores relative ones */
  private getApplicationDirectories(): string[] {
    const {env} = this.probe;
    const data =
      env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
        ? env.XDG_DATA_HOME
        : path.join(env.HOME || os.homedir(), '.local', 'share');
    const dirs = (env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter((d) => path.isAbsolute(d));
    return [data, ...dirs].map((d) => path.join(d, 'applications'));
  }

  /** Whether the `TryExec` of an entry exists, as a path or in the `PATH` */
  private async hasProgram(program: string): Promise<boolean> {
    if (path.isAbsolute(program)) {
      return await this.probe.exists(program);
    }
    for (const directory of (this.probe.env.PATH ?? '').split(':').filter(Boolean)) {
      if (await this.probe.exists(path.join(directory, program))) {
        return true;
      }
    }
    return false;
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalKdeAuthorizationCheck = new OptionalKdeAuthorizationCheck();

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
    const notAsked: string[] = [];
    try {
      for (const {name, method, params} of CHANNELS) {
        if (!helper.running) {
          notAsked.push(name);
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
      : doctor.nokOptional(
          `${summary}. Not working: ${fails.join('; ')}` +
            (notAsked.length > 0 ? `. Not checked, since the helper stopped: ${notAsked.join(', ')}` : ''),
        );
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return (
      'Run Appium in the desktop session that the apps run in. On GNOME install the extension with ' +
      `${cliConsole.styleText('bold', CONFIGURE_GNOME)} and log out and in (it also switches off hot corners and ` +
      `animations; ${cliConsole.styleText('bold', '-- --keep-settings')} leaves those alone); see the guides of the ` +
      'driver for the rest'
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

/** @returns The versions of GNOME Shell that the `metadata.json` in the directory lists, or null if it cannot be read */
async function readShellVersions(probe: Probe, directory: string): Promise<number[] | null> {
  return parseShellVersions(await probe.readText(path.join(directory, 'metadata.json')));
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
  const types = isSameOrNewer(version, KWIN_ANY_CHARACTER)
    ? 'any character'
    : isSameOrNewer(version, KWIN_LAYOUT_CHARACTERS)
      ? 'only the characters of the layout'
      : 'only the characters of the US layout';
  return {text: `${name} (types ${types})`, supported: true};
}

function describeFailure(e: unknown): string {
  const message =
    e instanceof HelperRequestError ? e.message.replace(/ \(helper error -?\d+\)$/, '') : (e as Error).message;
  return message.length > 300 ? `${message.slice(0, 300)}...` : message;
}
