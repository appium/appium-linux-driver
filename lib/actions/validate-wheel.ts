import {errors} from 'appium/driver.js';

import {MAX_SCROLL_PX, readDuration} from './limits.js';
import {readElementOrigin} from './origin.js';
import type {WheelAction} from './types.js';

/**
 * @param type - The type of the action
 * @param action - The action as the client sent it
 * @returns The action with the defaults filled in, or null if it is not a wheel action
 * @throws {errors.InvalidArgumentError} If a wheel action is malformed
 */
export function validateWheelAction(type: string, action: Record<string, unknown>): WheelAction | null {
  if (type !== 'scroll') {
    return null;
  }
  const [x, y, deltaX, deltaY] = ['x', 'y', 'deltaX', 'deltaY'].map((name) => readNumber(action, name));
  for (const [name, delta] of [
    ['deltaX', deltaX],
    ['deltaY', deltaY],
  ] as const) {
    if (Math.abs(delta) > MAX_SCROLL_PX) {
      throw new errors.InvalidArgumentError(`The ${name} '${delta}' is more than ${MAX_SCROLL_PX} pixels`);
    }
  }
  return {
    type,
    x,
    y,
    deltaX,
    deltaY,
    duration: readDuration(action.duration, 'scroll') ?? 0,
    origin: readOrigin(action.origin),
  };
}

function readNumber(action: Record<string, unknown>, name: string): number {
  const value = action[name];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new errors.InvalidArgumentError(`A scroll needs a number ${name}, got '${JSON.stringify(value)}'`);
  }
  return value;
}

function readOrigin(origin: unknown): WheelAction['origin'] {
  if (origin === undefined || origin === 'viewport') {
    return origin ?? 'viewport';
  }
  const element = readElementOrigin(origin);
  if (!element) {
    throw new errors.InvalidArgumentError(`The origin '${JSON.stringify(origin)}' is not viewport or an element`);
  }
  return element;
}
