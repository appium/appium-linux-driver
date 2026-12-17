import type {HelperRequestError} from '../../lib/helper/client.js';
import {HelperManager} from '../../lib/helper/manager.js';
import {PROTOCOL_VERSION} from '../../lib/helper/protocol.js';

/** Answers like the helper and records the requests; the `version` request is answered but not recorded */
export class FakeHelper {
  readonly requests: string[] = [];
  running = true;
  /** The protocol version that `version` reports */
  protocol = PROTOCOL_VERSION;
  /** Makes the requests wait for this long before they are answered */
  delayMs = 0;

  constructor(private readonly failure?: HelperRequestError) {}

  async request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (method === 'version') {
      return {version: 'test', protocol: this.protocol} as T;
    }
    this.requests.push([method, ...Object.values(params)].join(' '));
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    if (this.failure) {
      throw this.failure;
    }
    return {} as T;
  }

  async stop(): Promise<void> {
    this.running = false;
  }
}

/** @returns A manager that hands out the stand-in instead of starting the real helper */
export function createHelperManager(helper: FakeHelper, releaseTimeoutMs?: number): HelperManager {
  return new HelperManager(() => helper, releaseTimeoutMs);
}

/** @returns A manager whose helper must not be started */
export function createIdleHelperManager(): HelperManager {
  return new HelperManager(() => {
    throw new Error('The helper must not be started');
  });
}
