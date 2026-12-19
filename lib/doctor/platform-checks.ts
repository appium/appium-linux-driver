import type {AppiumLogger, DoctorCheckResult, IDoctorCheck} from '@appium/types';
import {doctor} from 'appium/support.js';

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
