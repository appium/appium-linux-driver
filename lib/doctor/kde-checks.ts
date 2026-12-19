import path from 'node:path';

import type {DoctorCheckResult} from '@appium/types';
import {console as cliConsole, doctor} from 'appium/support.js';

import {resolveHelperPath} from '../helper/index.js';
import {CONFIGURE_KDE} from './constants.js';
import {getDataDirectories} from './data-directories.js';
import {isListedByKde, parseCommaList, parseDesktopEntry, parseExecProgram} from './desktop-file.js';
import {systemProbe} from './probe.js';
import type {Probe} from './probe.js';
import {OptionalSessionCheck} from './session-check.js';
import {isSameOrNewer, parseKWinVersion} from './versions.js';

/** The first KWin that gives screenshots to every client and restricts input only for sandboxed ones: 6.8's betas */
const KWIN_UNRESTRICTED = [6, 7, 90];
/** What the desktop file of the helper has to ask for, as `configure-kde-session` writes it */
const KDE_GRANTS = {
  'X-KDE-DBUS-Restricted-Interfaces': 'org.kde.KWin.ScreenShot2',
  'X-KDE-Wayland-Interfaces': 'org_kde_kwin_fake_input',
};
/** KWin loads a decoration from a plugin of one of these kinds: 6.0 to 6.2 use the first, later versions the second */
const KDE_DECORATION_KINDS = ['org.kde.kdecoration2', 'org.kde.kdecoration3'];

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

  /** The `applications` directories of the user and of `XDG_DATA_DIRS` */
  private getApplicationDirectories(): string[] {
    return getDataDirectories(this.probe.env).map((d) => path.join(d, 'applications'));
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

/** Checks that KWin has a decoration theme, whose title bar it then draws and excludes from the content area */
export class OptionalKdeDecorationCheck extends OptionalSessionCheck {
  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    if (!(await this.isKde())) {
      return doctor.okOptional('Skipped: the session is not KDE');
    }
    const pluginDirs = await findQtPluginDirectories(this.probe);
    if (pluginDirs.length === 0) {
      return doctor.okOptional(
        'Skipped: no Qt 6 plugin directory was found (qtpaths6 and qmake6 are not installed, and none of the usual ' +
          'directories exists)',
      );
    }
    const themes: string[] = [];
    for (const pluginDir of pluginDirs) {
      for (const kind of KDE_DECORATION_KINDS) {
        for (const file of await this.probe.listDirectory(path.join(pluginDir, kind))) {
          // The Aurorae plugins load themes from files; they are not a theme themselves
          if (file.endsWith('.so') && !file.includes('aurorae')) {
            themes.push(file.slice(0, -'.so'.length));
          }
        }
      }
    }
    return themes.length > 0
      ? doctor.okOptional(`KWin has a decoration theme: ${themes.join(', ')}`)
      : doctor.nokOptional(
          `No decoration theme for KWin was found in ${pluginDirs.map((d) => `'${d}'`).join(', ')}. Without one, an ` +
            'application that draws its own title bar has it in its window, and pointer positions are off by its height',
        );
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return (
      `Install a KWin decoration theme, such as ${cliConsole.styleText('bold', 'Breeze')} (the package ` +
      'breeze, kwin-style-breeze or plasma-breeze, by distribution)'
    );
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalKdeDecorationCheck = new OptionalKdeDecorationCheck();

/**
 * @returns The existing directories of the Qt 6 plugins: those that `qtpaths6` or else `qmake6` tells, and
 *   `QT_PLUGIN_PATH`; when neither tool is installed, the usual places of the distributions (`/usr/lib/qt6/plugins`,
 *   `/usr/lib64/qt6/plugins`, `/usr/lib/<architecture>-linux-gnu/qt6/plugins`)
 */
async function findQtPluginDirectories(probe: Probe): Promise<string[]> {
  const told =
    (await probe.run('qtpaths6', ['--plugin-dir'])) || (await probe.run('qmake6', ['-query', 'QT_INSTALL_PLUGINS']));
  const candidates = [...(told ? [told] : []), ...(probe.env.QT_PLUGIN_PATH ?? '').split(':').filter(Boolean)];
  if (!told) {
    for (const lib of ['/usr/lib', '/usr/lib64', '/usr/local/lib']) {
      candidates.push(path.join(lib, 'qt6', 'plugins'));
      for (const entry of await probe.listDirectory(lib)) {
        if (entry.includes('-linux-')) {
          candidates.push(path.join(lib, entry, 'qt6', 'plugins'));
        }
      }
    }
  }
  const found: string[] = [];
  for (const candidate of new Set(candidates)) {
    if (await probe.exists(candidate)) {
      found.push(candidate);
    }
  }
  return found;
}
