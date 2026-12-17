import type {AppiumLogger, DoctorCheckResult, IDoctorCheck} from '@appium/types';
import {console as cliConsole, doctor} from 'appium/support.js';

import {HelperClient, resolveHelperPath} from '../helper/client.js';

/** Checks that the native helper binary works */
export class OptionalHelperCheck implements IDoctorCheck {
  log!: AppiumLogger;

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    const helper = resolveHelperPath();
    if (!helper) {
      return doctor.nokOptional(
        `No native helper binary for ${process.platform}-${process.arch} was found (needed for pointer/keyboard input)`,
      );
    }
    const client = HelperClient.start(helper, this.log);
    try {
      const info = await client.info();
      return doctor.okOptional(`The native helper ${info.version} (protocol ${info.protocol}) works at '${helper}'`);
    } catch (e) {
      return doctor.nokOptional(`The native helper at '${helper}' does not respond: ${(e as Error).message}`);
    } finally {
      await client.stop();
    }
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return (
      `Prebuilt binaries ship for linux-x64 and linux-arm64. Elsewhere build the helper with ` +
      `${cliConsole.styleText('bold', 'npm run build:helper')} (needs a Rust toolchain), ` +
      `or point ${cliConsole.styleText('bold', 'APPIUM_LINUX_HELPER')} to a binary`
    );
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
export const optionalHelperCheck = new OptionalHelperCheck();

/** Reports the display session type */
export class OptionalSessionTypeCheck implements IDoctorCheck {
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
export const optionalSessionTypeCheck = new OptionalSessionTypeCheck();
