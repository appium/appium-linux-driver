import type {KeyAction} from '@appium/types';
import {errors} from 'appium/driver.js';

import {ensureKnownKey} from '../helper/index.js';

/**
 * @param type - The type of the action
 * @param action - The action as the client sent it
 * @returns The action if it is a key action, else null
 * @throws {errors.InvalidArgumentError} If a key action is malformed or presses a key that cannot be typed
 */
export function validateKeyAction(type: string, action: object): KeyAction | null {
  if (type !== 'keyDown' && type !== 'keyUp') {
    return null;
  }
  const {value} = action as {value: unknown};
  if (typeof value !== 'string' || Array.from(value).length !== 1) {
    throw new errors.InvalidArgumentError('A key action needs a value of exactly one character');
  }
  ensureKnownKey(value);
  return action as KeyAction;
}
