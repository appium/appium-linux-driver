import type {AppInfo} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';

declare module '../driver.js' {
  interface LinuxDriver {
    linuxListApplications(): Promise<AppInfo[]>;
  }
}

/** `linux: listApplications`: all applications registered on the AT-SPI bus (useful to debug attaching) */
export async function linuxListApplications(this: LinuxDriver): Promise<AppInfo[]> {
  return await this.listApplications();
}
