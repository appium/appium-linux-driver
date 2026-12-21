/**
 * Newline-delimited JSON-RPC between the driver and the native helper (native/ in this repository).
 * One request or response per line on stdin/stdout; stderr carries the helper's logs. A request starts with its
 * `id` (`{"id":1,...`): the helper answers a line that is too long to parse with that id, so that it fails at once.
 * The `capture.*` requests are answered on a thread of their own, so a response may come after those of later requests:
 * the client matches them by `id`.
 */
export const PROTOCOL_VERSION = 11;
/** The first protocol with the `input.*` methods that the driver uses; an older helper does not type or press */
export const INPUT_PROTOCOL = 2;
/** The first protocol with the `window.*` methods */
export const WINDOW_PROTOCOL = 3;
/** The first protocol whose `input.button` tracks the buttons that are down, so that `input.release` lets them go */
export const POINTER_PROTOCOL = 4;
/** The first protocol with `input.scroll` */
export const SCROLL_PROTOCOL = 5;
/** The first protocol with `capture.screenshot` */
export const CAPTURE_PROTOCOL = 6;
/** The first protocol with `clipboard.getText` and `clipboard.setText` */
export const CLIPBOARD_PROTOCOL = 7;
/** The first protocol with `display.list` */
export const DISPLAY_PROTOCOL = 8;
/** The first protocol whose windows report `active` and whose `window.update` takes `activate` */
export const ACTIVATE_PROTOCOL = 9;
/** The first protocol whose `capture.screenshot` takes `format`, `quality` and `scale`, so that it can answer a JPEG */
export const JPEG_PROTOCOL = 10;
/** The first protocol with `window.close` */
export const CLOSE_PROTOCOL = 11;

/** A request from the driver to the helper */
export interface HelperRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

/** The error part of a failed response */
export interface HelperError {
  code: number;
  message: string;
}

/** A response; carries either `result` or `error` */
export interface HelperResponse {
  id: number;
  result?: unknown;
  error?: HelperError;
}

/** A message that the helper or the streamer sends on its own, without a request; it has no `id` */
export interface HelperNotification {
  method: string;
  params?: Record<string, unknown>;
}

/** JSON-RPC 2.0 error code: the method does not exist */
export const ERROR_METHOD_NOT_FOUND = -32601;
/** JSON-RPC 2.0 error code: the parameters are invalid */
export const ERROR_INVALID_PARAMS = -32602;
/** JSON-RPC 2.0 error code: the helper failed internally */
export const ERROR_INTERNAL = -32603;
/** Server error: the desktop session has no compositor channel for the request (e.g. no input injection) */
export const ERROR_UNAVAILABLE = -32001;
/** Server error: the object that the request names (a window) does not exist */
export const ERROR_NOT_FOUND = -32002;

/** Result of the `version` method */
export interface HelperInfo {
  version: string;
  protocol: number;
}
