import type {HelperRequestError} from '../../lib/helper/client.js';

/** Answers like the helper and records the requests */
export class FakeHelper {
  readonly requests: string[] = [];
  running = true;
  constructor(private readonly failure?: HelperRequestError) {}

  async request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.requests.push([method, ...Object.values(params)].join(' '));
    if (this.failure) {
      throw this.failure;
    }
    return {} as T;
  }

  async stop(): Promise<void> {
    this.running = false;
  }
}
