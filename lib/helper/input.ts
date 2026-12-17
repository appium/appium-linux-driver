import {errors} from 'appium/driver.js';

import {HelperRequestError} from './client.js';
import {NULL_KEY, getSpecialKeyCode, isModifierCode, isSpecialKeyRange} from './keys.js';
import {ERROR_INVALID_PARAMS, ERROR_UNAVAILABLE} from './protocol.js';

/** The part of the helper client that the input needs; lets tests answer in its place */
export interface HelperRequester {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

const KEY_CTRL = 29;
const KEY_A = 30;
const KEY_BACKSPACE = 14;
const KEY_END = 107;

/** Keyboard input through the native helper. The helper's errors are reported as W3C driver errors */
export class HelperInput {
  constructor(private readonly helper: HelperRequester) {}

  /**
   * Presses or releases one key of a W3C key action.
   *
   * @param value - A single character of the US layout, or a W3C special key such as `` (Enter)
   * @param down - Press when true, release when false
   * @throws {errors.InvalidArgumentError} If the key does not exist on the US layout
   * @throws {errors.UnsupportedOperationError} If the session offers no input injection
   */
  async key(value: string, down: boolean): Promise<void> {
    if (value === NULL_KEY) {
      return;
    }
    const code = getSpecialKeyCode(value);
    if (code !== undefined) {
      await this.send('input.key', {code, down});
    } else if (isSpecialKeyRange(value)) {
      throw new errors.InvalidArgumentError(`The special key ${toCodePoint(value)} is not supported`);
    } else {
      await this.send('input.key', {char: value, down});
    }
  }

  /**
   * Types text as Send Keys does: runs of characters are typed, special keys are pressed, and a modifier stays
   * held until the NULL key or the end of the text.
   *
   * @param text - The text, which may contain W3C special keys
   */
  async typeText(text: string): Promise<void> {
    const heldCodes: number[] = [];
    let run = '';
    const flush = async () => {
      if (!run) {
        return;
      }
      // Typing releases the Shift that it presses itself, so with a modifier held every key is pressed on its own
      if (heldCodes.length > 0) {
        for (const char of run) {
          await this.key(char, true);
          await this.key(char, false);
        }
      } else {
        await this.send('input.type', {text: run});
      }
      run = '';
    };
    const releaseHeld = async () => {
      for (const code of heldCodes.splice(0).reverse()) {
        await this.send('input.key', {code, down: false});
      }
    };
    try {
      for (const char of text) {
        const code = getSpecialKeyCode(char);
        if (char === NULL_KEY) {
          await flush();
          await releaseHeld();
        } else if (code === undefined && !isSpecialKeyRange(char)) {
          run += char;
        } else {
          await flush();
          await this.key(char, true);
          if (code !== undefined && isModifierCode(code)) {
            heldCodes.push(code);
          } else {
            await this.key(char, false);
          }
        }
      }
      await flush();
    } finally {
      await releaseHeld().catch(() => {});
    }
  }

  /** Selects the content of the focused field and deletes it */
  async clearFocused(): Promise<void> {
    await this.chord(KEY_CTRL, KEY_A);
    await this.send('input.key', {code: KEY_BACKSPACE, down: true});
    await this.send('input.key', {code: KEY_BACKSPACE, down: false});
  }

  /** Moves the caret of the focused field to its end */
  async moveToEnd(): Promise<void> {
    await this.chord(KEY_CTRL, KEY_END);
  }

  /** Releases the keys that earlier key actions hold */
  async releaseAll(): Promise<void> {
    await this.send('input.release');
  }

  private async chord(modifier: number, code: number): Promise<void> {
    await this.send('input.key', {code: modifier, down: true});
    try {
      await this.send('input.key', {code, down: true});
      await this.send('input.key', {code, down: false});
    } finally {
      await this.send('input.key', {code: modifier, down: false});
    }
  }

  private async send(method: string, params?: Record<string, unknown>): Promise<void> {
    try {
      await this.helper.request(method, params);
    } catch (e) {
      throw toDriverError(e);
    }
  }
}

/**
 * @param error - An error of a helper request
 * @returns The W3C driver error that stands for it; other errors are returned as they are
 */
export function toDriverError(error: unknown): Error {
  if (error instanceof HelperRequestError) {
    if (error.code === ERROR_UNAVAILABLE) {
      return new errors.UnsupportedOperationError(error.message);
    }
    if (error.code === ERROR_INVALID_PARAMS) {
      return new errors.InvalidArgumentError(error.message);
    }
  }
  return error as Error;
}

function toCodePoint(key: string): string {
  return `U+${key.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')}`;
}
