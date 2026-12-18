import {errors} from 'appium/driver.js';

import {HelperRequestError} from './client.js';
import {ERROR_INTERNAL} from './protocol.js';
import {convertToDriverError} from './request.js';
import type {HelperRequester} from './request.js';

/** The text of the clipboard through the native helper. The helper's errors are reported as W3C driver errors */
export class HelperClipboard {
  constructor(private readonly helper: HelperRequester) {}

  /**
   * @returns The text of the clipboard; empty if it holds none, or only something that is no text
   * @throws {errors.UnsupportedOperationError} If the session has no way to reach the clipboard
   * @throws {errors.UnknownError} If the compositor or the program that owns the clipboard failed to hand it over
   */
  async getText(): Promise<string> {
    const result = await this.send<{text?: unknown}>('clipboard.getText', {});
    if (typeof result?.text !== 'string') {
      throw new errors.UnknownError('The native helper returned no text');
    }
    return result.text;
  }

  /**
   * Makes the text the content of the clipboard, which stays until another program takes over.
   *
   * @throws {errors.UnsupportedOperationError} If the session has no way to reach the clipboard
   * @throws {errors.InvalidArgumentError} If the text is longer than 1 MiB or has a NUL character
   * @throws {errors.UnknownError} If the compositor failed to take it
   */
  async setText(text: string): Promise<void> {
    await this.send('clipboard.setText', {text});
  }

  private async send<T>(method: string, params: Record<string, unknown>): Promise<T> {
    try {
      return await this.helper.request<T>(method, params);
    } catch (e) {
      if (e instanceof HelperRequestError && e.code === ERROR_INTERNAL) {
        throw new errors.UnknownError(e.message);
      }
      throw convertToDriverError(e);
    }
  }
}
