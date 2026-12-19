import path from 'node:path';

import type {AppiumLogger, DoctorCheckResult, IDoctorCheck} from '@appium/types';
import {console as cliConsole, doctor} from 'appium/support.js';

import {AtspiSession} from '../atspi/index.js';
import {OptionalSessionCheck} from './session-check.js';

const DEFAULT_DATA_DIRS = ['/usr/local/share', '/usr/share'];
/** The D-Bus service that starts the accessibility bus; every distribution installs its file under this name */
const ATSPI_SERVICE = 'org.a11y.Bus.service';
const ATSPI_REGISTRY = 'at-spi2-registryd';

/** Checks that the AT-SPI accessibility bus is reachable */
export class AtspiBusCheck implements IDoctorCheck {
  log!: AppiumLogger;

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    if (process.platform !== 'linux') {
      return doctor.nok('Skipped: not running on Linux');
    }
    try {
      const connection = await AtspiSession.connect(5000);
      try {
        await connection.listApplications(); // proves that the registry answers, not only the launcher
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

/** Checks that `at-spi2-core` is installed, by the programs that its D-Bus service starts */
export class OptionalAtspiPackageCheck extends OptionalSessionCheck {
  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    const dataDirs = this.probe.env.XDG_DATA_DIRS?.split(':').filter(Boolean) ?? DEFAULT_DATA_DIRS;
    const launcher = await this.findLauncher(dataDirs);
    if (!launcher) {
      return doctor.nokOptional(
        `The D-Bus service ${ATSPI_SERVICE} was not found in ${dataDirs.join(', ')}, so at-spi2-core is not ` +
          'installed and nothing starts the accessibility bus',
      );
    }
    const registry = path.join(path.dirname(launcher), ATSPI_REGISTRY);
    const missing: string[] = [];
    for (const program of [launcher, registry]) {
      if (!(await this.probe.exists(program))) {
        missing.push(program);
      }
    }
    return missing.length > 0
      ? doctor.nokOptional(`at-spi2-core is incomplete: ${missing.join(' and ')} not found`)
      : doctor.okOptional(`at-spi2-core is installed: the bus launcher is '${launcher}'`);
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return `Install ${cliConsole.styleText('bold', 'at-spi2-core')} with the package manager of your distribution`;
  }

  /** @returns The program that the service file names, from the first data directory that has the file */
  private async findLauncher(dataDirs: string[]): Promise<string | null> {
    for (const dir of dataDirs) {
      const service = await this.probe.readText(path.join(dir, 'dbus-1', 'services', ATSPI_SERVICE));
      const program = /^Exec=(\S+)/m.exec(service ?? '')?.[1];
      if (program) {
        return program;
      }
    }
    return null;
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalAtspiPackageCheck = new OptionalAtspiPackageCheck();
