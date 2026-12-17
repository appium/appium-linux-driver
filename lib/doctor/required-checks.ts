import type {AppiumLogger, DoctorCheckResult, IDoctorCheck} from '@appium/types';
import colors from '@colors/colors';
import {doctor} from 'appium/support.js';

import {connectAtspi} from '../atspi/transport.js';

export class LinuxPlatformCheck implements IDoctorCheck {
  log!: AppiumLogger;

  async diagnose(): Promise<DoctorCheckResult> {
    return process.platform === 'linux'
      ? doctor.ok('The host is running Linux')
      : doctor.nok(`The Linux driver can only run on Linux, but this host is '${process.platform}'`);
  }

  async fix(): Promise<string> {
    return 'Run Appium on a Linux machine, inside the desktop session that owns the apps to automate';
  }

  hasAutofix(): boolean {
    return false;
  }

  isOptional(): boolean {
    return false;
  }
}
export const linuxPlatformCheck = new LinuxPlatformCheck();

export class AtspiBusCheck implements IDoctorCheck {
  log!: AppiumLogger;

  async diagnose(): Promise<DoctorCheckResult> {
    if (process.platform !== 'linux') {
      return doctor.nok('Skipped: not running on Linux');
    }
    try {
      const connection = await connectAtspi(5000);
      connection.close();
      return doctor.ok('The AT-SPI accessibility bus is reachable');
    } catch (e) {
      return doctor.nok((e as Error).message);
    }
  }

  async fix(): Promise<string> {
    return (
      `Install ${colors.bold('at-spi2-core')} and run Appium from within the user's desktop session, ` +
      `or under ${colors.bold('dbus-run-session')} when using a headless compositor`
    );
  }

  hasAutofix(): boolean {
    return false;
  }

  isOptional(): boolean {
    return false;
  }
}
export const atspiBusCheck = new AtspiBusCheck();
