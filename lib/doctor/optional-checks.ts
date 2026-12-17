import type {AppiumLogger, DoctorCheckResult, IDoctorCheck} from '@appium/types';
import colors from '@colors/colors';
import {doctor} from 'appium/support.js';

import {HelperClient, resolveHelperPath} from '../helper/client.js';

export class OptionalHelperCheck implements IDoctorCheck {
  log!: AppiumLogger;

  async diagnose(): Promise<DoctorCheckResult> {
    const helper = resolveHelperPath();
    if (!helper) {
      return doctor.nokOptional('The native helper binary cannot be found (needed for pointer/keyboard input)');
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

  async fix(): Promise<string> {
    return (
      `Build the helper with ${colors.bold('npm run build:helper')} (needs a Rust toolchain), ` +
      `or point ${colors.bold('APPIUM_LINUX_HELPER')} to a prebuilt binary`
    );
  }

  hasAutofix(): boolean {
    return false;
  }

  isOptional(): boolean {
    return true;
  }
}
export const optionalHelperCheck = new OptionalHelperCheck();

export class OptionalSessionTypeCheck implements IDoctorCheck {
  log!: AppiumLogger;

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

  async fix(): Promise<string> {
    return 'Start Appium from the desktop session, or export WAYLAND_DISPLAY of your headless compositor';
  }

  hasAutofix(): boolean {
    return false;
  }

  isOptional(): boolean {
    return true;
  }
}
export const optionalSessionTypeCheck = new OptionalSessionTypeCheck();
