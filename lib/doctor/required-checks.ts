import type {AppiumLogger, DoctorCheckResult, IDoctorCheck} from '@appium/types';
import {console as cliConsole, doctor} from 'appium/support.js';

import {connectAtspi, listApplications} from '../atspi/index.js';

/** Checks that the host runs Linux */
export class LinuxPlatformCheck implements IDoctorCheck {
  log!: AppiumLogger;

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    return process.platform === 'linux'
      ? doctor.ok('The host is running Linux')
      : doctor.nok(`The Linux driver can only run on Linux, but this host is '${process.platform}'`);
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return 'Run Appium on a Linux machine, inside the desktop session that owns the apps to automate';
  }

  /** Nothing can be fixed automatically */
  hasAutofix(): boolean {
    return false;
  }

  /** Whether a failure only degrades the driver */
  isOptional(): boolean {
    return false;
  }
}
/** Instance registered in the driver's doctor checks */
export const linuxPlatformCheck = new LinuxPlatformCheck();

/** Checks that the AT-SPI accessibility bus is reachable */
export class AtspiBusCheck implements IDoctorCheck {
  log!: AppiumLogger;

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    if (process.platform !== 'linux') {
      return doctor.nok('Skipped: not running on Linux');
    }
    try {
      const connection = await connectAtspi(5000);
      try {
        await listApplications(connection.a11y); // proves that the registry answers, not only the launcher
      } finally {
        connection.close();
      }
      return doctor.ok('The AT-SPI accessibility bus is reachable');
    } catch (e) {
      return doctor.nok((e as Error).message);
    }
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return (
      `Install ${cliConsole.styleText('bold', 'at-spi2-core')} and run Appium from within the user's desktop session, ` +
      `or under ${cliConsole.styleText('bold', 'dbus-run-session')} when using a headless compositor`
    );
  }

  /** Nothing can be fixed automatically */
  hasAutofix(): boolean {
    return false;
  }

  /** Whether a failure only degrades the driver */
  isOptional(): boolean {
    return false;
  }
}
/** Instance registered in the driver's doctor checks */
export const atspiBusCheck = new AtspiBusCheck();
