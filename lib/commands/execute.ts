import type {StringRecord} from '@appium/types';

import type {LinuxDriver} from '../driver.js';

declare module '../driver.js' {
  interface LinuxDriver {
    execute(...args: Parameters<typeof execute>): ReturnType<typeof execute>;
  }
}

/**
 * Dispatches `linux: <method>` scripts to the commands of the execute method map.
 *
 * @param script - The script to execute
 * @param args - Arguments to pass to the script
 */
export async function execute(this: LinuxDriver, script: string, args?: readonly any[] | StringRecord): Promise<any> {
  // Other scripts belong to the web page when a web view is selected
  if (this.chromedriver && !/^\s*linux:/.test(String(script))) {
    return await this.chromedriver.jwproxy.command('/execute/sync', 'POST', {script, args: args ?? []});
  }
  this.log.info(`Executing extension command '${script}'`);
  const formattedScript = String(script)
    .trim()
    .replace(/^linux:\s*/, 'linux: ');
  return await this.executeMethod(formattedScript, [preprocessExecuteMethodArgs(args)]);
}

/** Execute methods take one options object, which clients send as the single element of an array */
function preprocessExecuteMethodArgs(args?: readonly any[] | StringRecord): StringRecord {
  return (Array.isArray(args) ? args[0] : args) ?? {};
}
