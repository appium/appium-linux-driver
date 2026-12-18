import assert from 'node:assert/strict';

import {HelperClient, resolveHelperPath} from '../lib/helper/client.js';

export const HOST: string = process.env.APPIUM_TEST_SERVER_HOST || '127.0.0.1';
export const PORT: number = parseInt(process.env.APPIUM_TEST_SERVER_PORT || '', 10) || 4723;
export const TEST_TIMEOUT: number = 120000;
/** Application under test; GNOME Calculator is a GTK4 app with stable accessible ids */
export const TEST_APP: string = process.env.APPIUM_TEST_APP || 'gnome-calculator';

const W3C_ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

/** Extracts the element id from the W3C element reference returned by the find commands */
export const elementId = (el: Record<string, string>): string => el[W3C_ELEMENT_KEY];

/** @returns The size of the screen that the session has, in the pixels that input and window positions use */
export async function readScreenSize(): Promise<{width: number; height: number}> {
  const path = resolveHelperPath();
  assert.ok(path, 'build the helper first (npm run build:helper), or point APPIUM_LINUX_HELPER to a build');
  const helper = HelperClient.start(path, {debug() {}, warn() {}} as any);
  try {
    return (await helper.request<{region: {width: number; height: number}}>('input.info')).region;
  } finally {
    await helper.stop();
  }
}
