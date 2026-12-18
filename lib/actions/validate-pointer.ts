import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';

import {MAX_BUTTON, readDuration} from './limits.js';
import type {PointerAction, PointerOrigin} from './types.js';

/**
 * @param parameters - The `parameters` of a pointer source
 * @throws {errors.UnsupportedOperationError} If the pointer is a pen or a touch screen
 * @throws {errors.InvalidArgumentError} If the parameters are not an object, or the pointer type is unknown
 */
export function ensureMouse(parameters: unknown): void {
  if (
    parameters !== undefined &&
    (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters))
  ) {
    throw new errors.InvalidArgumentError(`The pointer parameters '${JSON.stringify(parameters)}' are not an object`);
  }
  const pointerType = (parameters as {pointerType?: unknown} | undefined)?.pointerType;
  if (pointerType === undefined || pointerType === 'mouse') {
    return;
  }
  if (pointerType === 'pen' || pointerType === 'touch') {
    throw new errors.UnsupportedOperationError(`The '${pointerType}' pointer is not supported, only 'mouse'`);
  }
  throw new errors.InvalidArgumentError(`Unknown pointer type '${JSON.stringify(pointerType)}'`);
}

/**
 * @param type - The type of the action
 * @param action - The action as the client sent it
 * @returns The action with the defaults filled in, or null if it is not a pointer action
 * @throws {errors.InvalidArgumentError} If a pointer action is malformed
 * @throws {errors.UnsupportedOperationError} If a button is a valid number that the mouse does not have
 */
export function validatePointerAction(type: string, action: Record<string, unknown>): PointerAction | null {
  switch (type) {
    case 'pointerDown':
    case 'pointerUp': {
      const {button} = action;
      if (!Number.isInteger(button) || (button as number) < 0) {
        throw new errors.InvalidArgumentError(`The button '${JSON.stringify(button)}' is not an integer from 0`);
      }
      if ((button as number) > MAX_BUTTON) {
        throw new errors.UnsupportedOperationError(
          `The button ${String(button)} is not supported, only 0 to ${MAX_BUTTON}`,
        );
      }
      return {type, button: button as number};
    }
    case 'pointerMove': {
      const {x, y} = action;
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new errors.InvalidArgumentError('A pointerMove needs numbers x and y');
      }
      return {
        type,
        x: x as number,
        y: y as number,
        duration: readDuration(action.duration, 'pointerMove') ?? 0,
        origin: readOrigin(action.origin),
      };
    }
    case 'pointerCancel':
      return {type};
    default:
      return null;
  }
}

/**
 * @param origin - The `origin` of a pointer move or a wheel scroll as the client sent it
 * @param allowPointer - Whether the origin may be the pointer, which a wheel scroll does not count from
 * @returns The origin, `viewport` if there is none
 * @throws {errors.InvalidArgumentError} If it is not viewport, pointer (if allowed) or an element
 */
export function readOrigin(origin: unknown, allowPointer = true): PointerOrigin {
  if (origin === undefined || origin === 'viewport' || (allowPointer && origin === 'pointer')) {
    return origin ?? 'viewport';
  }
  const element = typeof origin === 'object' && origin !== null ? util.unwrapElement(origin as never) : null;
  if (typeof element !== 'string' || !element) {
    throw new errors.InvalidArgumentError(
      `The origin '${JSON.stringify(origin)}' is not ${allowPointer ? 'viewport, pointer' : 'viewport'} or an element`,
    );
  }
  return {element};
}
