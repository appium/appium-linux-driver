import {spawn} from 'node:child_process';
import path from 'node:path';

import type {AppiumLogger, DoctorCheckResult, IDoctorCheck} from '@appium/types';
import {console as cliConsole, doctor} from 'appium/support.js';

import {HelperClient, PROTOCOL_VERSION, resolveHelperPath} from '../helper/index.js';
import {getModuleRoot} from '../utils/index.js';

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
      if (!(info.protocol >= PROTOCOL_VERSION)) {
        return doctor.nokOptional(
          `The native helper ${info.version} at '${helper}' speaks protocol ${info.protocol}, ` +
            `but the driver needs ${PROTOCOL_VERSION}. Update or rebuild it`,
        );
      }
      return doctor.okOptional(`The native helper ${info.version} (protocol ${info.protocol}) works at '${helper}'`);
    } catch (e) {
      return doctor.nokOptional(`The native helper at '${helper}' does not respond: ${(e as Error).message}`);
    } finally {
      await client.stop();
    }
  }

  /**
   * Runs the install script, which builds the helper from source with cargo. The release tooling strips the
   * package's `install` hook, so this is how a host without a working prebuilt binary gets the helper.
   *
   * @throws {Error} If the helper still does not work afterwards, e.g. because Rust is not installed
   */
  async fix(): Promise<string | null> {
    const script = path.join(getModuleRoot(), 'scripts', 'install.mjs');
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [script], {
        env: {...process.env, APPIUM_LINUX_FORCE_HELPER_BUILD: '1'},
        stdio: 'inherit',
      });
      child.once('error', reject);
      child.once('exit', () => resolve());
    });
    const result = await this.diagnose();
    if (!result.ok) {
      throw new Error(
        `${result.message} Install Rust ${cliConsole.styleText('bold', '1.89 or newer')} and retry, or point ` +
          `${cliConsole.styleText('bold', 'APPIUM_LINUX_HELPER')} to a binary`,
      );
    }
    return null;
  }

  /** The helper can be built from source on the host */
  hasAutofix(): boolean {
    return true;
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
