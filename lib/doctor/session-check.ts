import type {AppiumLogger, DoctorCheckResult, IDoctorCheck} from '@appium/types';

import {systemProbe} from './probe.js';
import type {Probe} from './probe.js';

/** A check that only degrades the driver when it fails, and cannot be fixed by the doctor */
export abstract class OptionalSessionCheck implements IDoctorCheck {
  log!: AppiumLogger;

  constructor(protected readonly probe: Probe = systemProbe) {}

  abstract diagnose(): Promise<DoctorCheckResult>;

  /** @returns What the user should do to make the check pass */
  abstract fix(): Promise<string>;

  /** Nothing can be fixed automatically */
  hasAutofix(): boolean {
    return false;
  }

  /** Whether a failure only degrades the driver */
  isOptional(): boolean {
    return true;
  }

  /** Whether the session is KDE; a headless one has no desktop name, so then it is whether KWin runs for the user */
  protected async isKde(): Promise<boolean> {
    const desktop = this.probe.env.XDG_CURRENT_DESKTOP;
    return desktop
      ? /kde|plasma/i.test(desktop)
      : (await this.probe.run('pgrep', ['-u', this.probe.uid, '-x', 'kwin_wayland'])) !== null;
  }

  /** Whether the session is GNOME; a headless one has no desktop name, so then it is whether GNOME Shell runs for the user */
  protected async isGnome(): Promise<boolean> {
    const desktop = this.probe.env.XDG_CURRENT_DESKTOP;
    return desktop
      ? /gnome/i.test(desktop)
      : (await this.probe.run('pgrep', ['-u', this.probe.uid, '-x', 'gnome-shell'])) !== null;
  }
}
