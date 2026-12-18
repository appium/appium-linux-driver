import {errors} from 'appium/driver.js';

import type {LinuxDriver} from '../driver.js';

declare module '../driver.js' {
  interface LinuxDriver {
    linuxGetClipboard(contentType?: string): Promise<string>;
    linuxSetClipboard(content: string, contentType?: string): Promise<void>;
  }
}

/**
 * Reads the text of the clipboard of the session. KDE (KWin) hands it over to the helper; GNOME does so through the
 * extension of the driver.
 *
 * @param contentType - The type of the content to get; only `plaintext` is supported
 * @returns The text as base64 of UTF-8; an empty string if the clipboard holds no text
 * @throws {errors.InvalidArgumentError} If the content type is not known
 * @throws {errors.UnsupportedOperationError} If the type is not supported, or the session has no way to reach the clipboard
 * @throws {errors.UnknownError} If the program that owns the clipboard did not hand it over
 */
export async function linuxGetClipboard(this: LinuxDriver, contentType = 'plaintext'): Promise<string> {
  checkContentType(contentType);
  return Buffer.from(await this.helper.getClipboardText(), 'utf8').toString('base64');
}

/**
 * Sets the text of the clipboard of the session, which stays until another program takes over.
 *
 * @param content - The text as base64 of UTF-8, at most 1 MiB once decoded
 * @param contentType - The type of the content to set; only `plaintext` is supported
 * @throws {errors.InvalidArgumentError} If the content type is not known, or the content is no base64 of UTF-8 text
 * @throws {errors.UnsupportedOperationError} If the type is not supported, or the session has no way to reach the clipboard
 */
export async function linuxSetClipboard(this: LinuxDriver, content: string, contentType = 'plaintext'): Promise<void> {
  checkContentType(contentType);
  await this.helper.setClipboardText(decodeText(content));
}

/** The types that mac2 and other drivers accept; only the first is supported */
const KNOWN_TYPES = ['plaintext', 'image', 'url'];
/** The longest text that the helper takes, in bytes of UTF-8 */
const MAX_TEXT_BYTES = 1 << 20;

function checkContentType(contentType: string): void {
  if (!KNOWN_TYPES.includes(contentType)) {
    throw new errors.InvalidArgumentError(
      `The content type '${contentType}' is not known; use one of ${KNOWN_TYPES.join(', ')}`,
    );
  }
  if (contentType !== 'plaintext') {
    throw new errors.UnsupportedOperationError(`The content type '${contentType}' is not supported; only plaintext is`);
  }
}

function decodeText(content: string): string {
  if (
    typeof content !== 'string' ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)
  ) {
    throw new errors.InvalidArgumentError('The content must be base64');
  }
  const bytes = Buffer.from(content, 'base64');
  if (bytes.length > MAX_TEXT_BYTES) {
    throw new errors.InvalidArgumentError(`The text is longer than ${MAX_TEXT_BYTES} bytes`);
  }
  if (bytes.includes(0)) {
    throw new errors.InvalidArgumentError('The text contains a NUL character');
  }
  try {
    // A leading U+FEFF is part of the text
    return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  } catch {
    throw new errors.InvalidArgumentError('The content must be base64 of UTF-8 text');
  }
}
