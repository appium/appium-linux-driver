import {fileURLToPath} from 'node:url';

import {node, util} from 'appium/support.js';

const MODULE_NAME = '@appium/linux-driver';

/**
 * Root directory of this package, found by its name so that a nested package.json does not confuse it.
 * The lookup runs once per process.
 *
 * @returns The full path to the module root
 * @throws {Error} If the root folder cannot be determined
 */
export const getModuleRoot = util.memoize(function getModuleRoot(): string {
  const root = node.getModuleRootSync(MODULE_NAME, fileURLToPath(import.meta.url));
  if (!root) {
    throw new Error(`Cannot find the root folder of the ${MODULE_NAME} Node.js module`);
  }
  return root;
});
