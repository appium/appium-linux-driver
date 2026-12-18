import {errors} from 'appium/driver.js';

/** The longest pause or timed move, and the longest total of them, that a call accepts: it blocks the session */
export const MAX_PAUSE_MS = 5 * 60 * 1000;
/** The longest total of the pauses and timed moves of a call */
export const MAX_TOTAL_PAUSE_MS = 10 * 60 * 1000;
/** The most actions of all sequences of a call */
export const MAX_ACTIONS = 10_000;
/** The most input sources of one call */
export const MAX_SOURCES = 32;
/** The most pixels that one scroll action moves on an axis */
export const MAX_SCROLL_PX = 1_000_000;
/** The most pixels that one request to the helper scrolls on an axis, as the helper allows; a scroll is split into requests */
export const MAX_SCROLL_REQUEST_PX = 100_000;
/** The smallest scroll step that the compositors keep: KWin takes 1/256 of a pixel, so less would be rounded away */
export const MIN_SCROLL_STEP_PX = 1 / 256;
/** The mouse buttons of W3C: left, middle, right, back, forward */
export const MAX_BUTTON = 4;

/**
 * @param duration - The value that the client sent, if any
 * @param name - What it is the duration of, for the error message
 * @returns The duration in milliseconds, or undefined if none was given
 * @throws {errors.InvalidArgumentError} If it is not an integer from 0 to `MAX_PAUSE_MS`
 */
export function readDuration(duration: unknown, name: string): number | undefined {
  if (duration === undefined) {
    return undefined;
  }
  if (!Number.isInteger(duration) || (duration as number) < 0 || (duration as number) > MAX_PAUSE_MS) {
    throw new errors.InvalidArgumentError(
      `The ${name} duration '${JSON.stringify(duration)}' is not an integer from 0 to ${MAX_PAUSE_MS}`,
    );
  }
  return duration as number;
}
