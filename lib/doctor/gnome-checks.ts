import os from 'node:os';
import path from 'node:path';

import type {DoctorCheckResult} from '@appium/types';
import {console as cliConsole, doctor} from 'appium/support.js';

import {BUNDLED_EXTENSION, CONFIGURE_GNOME, EXTENSION_UUID} from './constants.js';
import {systemProbe} from './probe.js';
import type {Probe} from './probe.js';
import {OptionalSessionCheck} from './session-check.js';
import {parseGnomeShellVersion, readShellVersions} from './versions.js';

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
