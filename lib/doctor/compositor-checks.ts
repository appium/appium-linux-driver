import type {DoctorCheckResult} from '@appium/types';
import {doctor} from 'appium/support.js';

import {BUNDLED_EXTENSION} from './constants.js';
import {systemProbe} from './probe.js';
import type {Probe} from './probe.js';
import {OptionalSessionCheck} from './session-check.js';
import {isSameOrNewer, parseGnomeShellVersion, parseKWinVersion, readShellVersions} from './versions.js';

const GNOME_INPUT = 45;
const KWIN_ALL_FEATURES = 6;
/** The first KWin that types any character: 6.6, whose betas are tagged 6.5.90 (the helper uses the same) */
const KWIN_ANY_CHARACTER = [6, 5, 90];
/** The first KWin whose `fake_input` takes a keysym (version 6), though it only types those of the layout */
const KWIN_LAYOUT_CHARACTERS = [6, 5, 0];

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

/** What a compositor version means for the driver */
interface Verdict {
  text: string;
  /** Whether the driver has all of its features with this version */
  supported: boolean;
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
  return {text: `${name} (types ${describeKWinTyping(version)})`, supported: true};
}

function describeKWinTyping(version: [number, number, number]): string {
  if (isSameOrNewer(version, KWIN_ANY_CHARACTER)) {
    return 'any character';
  }
  return isSameOrNewer(version, KWIN_LAYOUT_CHARACTERS)
    ? 'only the characters of the layout'
    : 'only the characters of the US layout';
}
