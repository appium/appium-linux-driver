import {errors} from 'appium/driver.js';

import {HelperRequestError} from './client.js';
import {NULL_KEY, ensureKnownKey, getSpecialKeyCode, isModifierCode, isSpecialKeyRange} from './keys.js';
import {ERROR_INVALID_PARAMS, ERROR_NOT_FOUND, ERROR_UNAVAILABLE} from './protocol.js';

/** The part of the helper client that the input needs; lets tests answer in its place */
export interface HelperRequester {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

const KEY_CTRL = 29;
const KEY_BACKSPACE = 14;
const KEY_END = 107;
/** Characters per `input.type`: a long text must not exceed the request size or time limits of the helper */
const TYPE_CHUNK_CHARS = 2000;

/** A key of a chord: an evdev code, or a character that the helper resolves with the layout */
type KeyRef = {code: number} | {char: string};

/** Keyboard input through the native helper. The helper's errors are reported as W3C driver errors */
export class HelperInput {
  constructor(private readonly helper: HelperRequester) {}

  /**
   * Presses or releases one key of a W3C key action.
   *
   * @param value - A single character, or a W3C special key such as `\uE007` (Enter)
   * @param down - Press when true, release when false
   * @returns Whether the key changed its state: a key that is already pressed, or a release of one that is not,
   *   does nothing
   * @throws {errors.InvalidArgumentError} If the compositor cannot type the character
   * @throws {errors.UnsupportedOperationError} If the session offers no input injection
   */
  async pressKey(value: string, down: boolean): Promise<boolean> {
    ensureKnownKey(value);
    if (value === NULL_KEY) {
      return false;
    }
    const code = getSpecialKeyCode(value);
    return await (code === undefined
      ? this.send('input.key', {char: value, down})
      : this.send('input.key', {code, down}));
  }

  /**
   * Types text as Send Keys does: runs of characters are typed, special keys are pressed, and a modifier stays
   * held until the NULL key or the end of the text. A special key that does not exist fails before anything is typed.
   * A modifier that was already held, for example by a key action, is left held.
   *
   * @param text - The text, which may hold W3C special keys
   */
  async typeText(text: string): Promise<void> {
    Array.from(text).forEach(ensureKnownKey);
    const pressedCodes: number[] = [];
    let run = '';
    const flush = async () => {
      const chars = Array.from(run);
      run = '';
      for (let start = 0; start < chars.length; start += TYPE_CHUNK_CHARS) {
        await this.send('input.type', {text: chars.slice(start, start + TYPE_CHUNK_CHARS).join('')});
      }
    };
    const releasePressed = async () => {
      for (const code of pressedCodes.splice(0).reverse()) {
        await this.send('input.key', {code, down: false});
      }
    };
    try {
      for (const char of text) {
        const code = getSpecialKeyCode(char);
        if (char === NULL_KEY) {
          await flush();
          await releasePressed();
        } else if (code === undefined && !isSpecialKeyRange(char)) {
          run += char;
        } else {
          await flush();
          const changed = await this.pressKey(char, true);
          if (code !== undefined && isModifierCode(code)) {
            if (changed) {
              pressedCodes.push(code);
            }
          } else {
            await this.pressKey(char, false);
          }
        }
      }
      await flush();
    } finally {
      await releasePressed().catch(() => {});
    }
  }

  /**
   * Moves the caret of the focused field to its end, then types the text.
   *
   * @param text - The text, which may hold W3C special keys
   */
  async appendText(text: string): Promise<void> {
    Array.from(text).forEach(ensureKnownKey);
    await this.pressChord({code: KEY_CTRL}, {code: KEY_END});
    await this.typeText(text);
  }

  /** Selects the content of the focused field and deletes it */
  async clearFocused(): Promise<void> {
    // The letter is a character, so that it is the right key on another layout too
    await this.pressChord({code: KEY_CTRL}, {char: 'a'});
    await this.send('input.key', {code: KEY_BACKSPACE, down: true});
    await this.send('input.key', {code: KEY_BACKSPACE, down: false});
  }

  /** Releases the keys that earlier key actions hold */
  async releaseAll(): Promise<void> {
    await this.send('input.release');
  }

  private async pressChord(modifier: KeyRef, key: KeyRef): Promise<void> {
    await this.send('input.key', {...modifier, down: true});
    try {
      await this.send('input.key', {...key, down: true});
      await this.send('input.key', {...key, down: false});
    } finally {
      await this.send('input.key', {...modifier, down: false});
    }
  }

  /** @returns Whether the helper changed the state of the key; true if it does not say */
  private async send(method: string, params?: Record<string, unknown>): Promise<boolean> {
    try {
      const result = await this.helper.request<{changed?: boolean} | undefined>(method, params);
      return result?.changed !== false;
    } catch (e) {
      throw convertToDriverError(e);
    }
  }
}

/**
 * @param error - An error of a helper request
 * @returns The W3C driver error that stands for it; other errors are returned as they are
 */
export function convertToDriverError(error: unknown): Error {
  if (error instanceof HelperRequestError) {
    if (error.code === ERROR_UNAVAILABLE) {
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
