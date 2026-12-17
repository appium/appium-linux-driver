/**
 * Newline-delimited JSON-RPC between the driver and the native helper (native/ in this repository).
 * One request or response per line on stdin/stdout; stderr carries the helper's logs.
 */
export const PROTOCOL_VERSION = 1;

export interface HelperRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface HelperError {
  code: number;
  message: string;
}

export interface HelperResponse {
  id: number;
  result?: unknown;
  error?: HelperError;
}

/** Error codes follow JSON-RPC 2.0 */
export const ERROR_METHOD_NOT_FOUND = -32601;
export const ERROR_INVALID_PARAMS = -32602;
export const ERROR_INTERNAL = -32603;

export interface HelperInfo {
  version: string;
  protocol: number;
}
