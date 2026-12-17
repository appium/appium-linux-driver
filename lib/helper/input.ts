import {errors} from 'appium/driver.js';

import {HelperRequestError} from './client.js';
import {NULL_KEY, ensureKnownKey, getSpecialKeyCode, isModifierCode, isSpecialKeyRange} from './keys.js';
import {ERROR_INVALID_PARAMS, ERROR_UNAVAILABLE} from './protocol.js';

/** The part of the helper client that the input needs; lets tests answer in its place */
export interface HelperRequester {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

const KEY_CTRL = 29;
const KEY_A = 30;
const KEY_BACKSPACE = 14;
const KEY_END = 107;
/** Characters per `input.type`: a long text must not exceed the request size or time limits of the helper */
const TYPE_CHUNK_CHARS = 2000;

/** Keyboard input through the native helper. The helper's errors are reported as W3C driver errors */
export class HelperInput {
  constructor(private readonly helper: HelperRequester) {}

  /**
   * Presses or releases one key of a W3C key action.
   *
   * @param value - A single character of the US layout, or a W3C special key such as `\uE007` (Enter)
   * @param down - Press when true, release when false
   * @throws {errors.InvalidArgumentError} If the key does not exist on the US layout
   * @throws {errors.UnsupportedOperationError} If the session offers no input injection
   */
  async pressKey(value: string, down: boolean): Promise<void> {
    ensureKnownKey(value);
    if (value === NULL_KEY) {
      return;
    }
    const code = getSpecialKeyCode(value);
    await (code === undefined ? this.send('input.key', {char: value, down}) : this.send('input.key', {code, down}));
  }

  /**
   * Types text as Send Keys does: runs of characters are typed, special keys are pressed, and a modifier stays
   * held until the NULL key or the end of the text. A special key that does not exist fails before anything is typed.
   *
   * @param text - The text, which may hold W3C special keys
   */
  async typeText(text: string): Promise<void> {
    Array.from(text).forEach(ensureKnownKey);
    const heldCodes: number[] = [];
    let run = '';
    const flush = async () => {
      if (!run) {
        return;
      }
      // Typing releases the Shift that it presses itself, so with a modifier held every key is pressed on its own
      if (heldCodes.length > 0) {
        for (const char of run) {
          await this.pressKey(char, true);
          await this.pressKey(char, false);
        }
      } else {
        const chars = Array.from(run);
        for (let start = 0; start < chars.length; start += TYPE_CHUNK_CHARS) {
          await this.send('input.type', {text: chars.slice(start, start + TYPE_CHUNK_CHARS).join('')});
        }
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
          await this.pressKey(char, true);
          if (code !== undefined && isModifierCode(code)) {
            heldCodes.push(code);
          } else {
            await this.pressKey(char, false);
          }
        }
      }
      await flush();
    } finally {
      await releaseHeld().catch(() => {});
    }
  }

  /**
   * Moves the caret of the focused field to its end, then types the text.
   *
   * @param text - The text, which may hold W3C special keys
   */
  async appendText(text: string): Promise<void> {
    Array.from(text).forEach(ensureKnownKey);
    await this.pressChord(KEY_CTRL, KEY_END);
    await this.typeText(text);
  }

  /** Selects the content of the focused field and deletes it */
  async clearFocused(): Promise<void> {
    await this.pressChord(KEY_CTRL, KEY_A);
    await this.send('input.key', {code: KEY_BACKSPACE, down: true});
    await this.send('input.key', {code: KEY_BACKSPACE, down: false});
  }

  /** Releases the keys that earlier key actions hold */
  async releaseAll(): Promise<void> {
    await this.send('input.release');
  }

  private async pressChord(modifier: number, code: number): Promise<void> {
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
