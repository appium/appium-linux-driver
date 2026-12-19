import path from 'node:path';

import type {AppiumLogger, DoctorCheckResult, IDoctorCheck} from '@appium/types';
import {doctor} from 'appium/support.js';

import {OptionalSessionCheck} from './session-check.js';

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

/** Reports the display session type */
export class OptionalDisplaySessionCheck implements IDoctorCheck {
  log!: AppiumLogger;

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    const type = process.env.XDG_SESSION_TYPE;
    const display = process.env.WAYLAND_DISPLAY ?? process.env.DISPLAY;
    return type || display
      ? doctor.okOptional(`Display session: ${type ?? 'unknown type'} (${display ?? 'no display variable'})`)
      : doctor.nokOptional(
          'No display session variables (XDG_SESSION_TYPE, WAYLAND_DISPLAY, DISPLAY) are set; ' +
            'fine for a headless compositor started by the test runner',
        );
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return 'Start Appium from the desktop session, or export WAYLAND_DISPLAY of your headless compositor';
  }

  /** Nothing can be fixed automatically */
  hasAutofix(): boolean {
    return false;
  }

  /** Whether a failure only degrades the driver */
  isOptional(): boolean {
    return true;
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalDisplaySessionCheck = new OptionalDisplaySessionCheck();
