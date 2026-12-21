import {errors} from 'appium/driver.js';

import {HelperRequestError} from './client.js';
import {ERROR_INVALID_PARAMS, ERROR_METHOD_NOT_FOUND, ERROR_NOT_FOUND, ERROR_UNAVAILABLE} from './protocol.js';

/** The part of the helper client that the features need; lets tests answer in its place */
export interface HelperRequester {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

/**
 * @param error - An error of a helper request
 * @returns The W3C driver error that stands for it; other errors are returned as they are
 */
export function convertToDriverError(error: unknown): Error {
  if (error instanceof HelperRequestError) {
    // A method can be missing in the compositor's part, e.g. in an old GNOME Shell extension
    if (error.code === ERROR_UNAVAILABLE || error.code === ERROR_METHOD_NOT_FOUND) {
      return new errors.UnsupportedOperationError(error.message);
    }
    if (error.code === ERROR_INVALID_PARAMS) {
      return new errors.InvalidArgumentError(error.message);
    }
    if (error.code === ERROR_NOT_FOUND) {
      return new errors.NoSuchWindowError(error.message);
    }
  }
  return error as Error;
}
