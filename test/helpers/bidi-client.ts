// A minimal WebDriver BiDi client over the WebSocket of Node, for the tests that look at the events themselves

import {ConditionUnmetError, waitForCondition} from 'asyncbox';

/** A BiDi event as it comes off the socket */
export interface BidiEvent {
  method: string;
  params: any;
}

/** Sends BiDi commands and keeps the events, so that a test may wait for one that came before it asked */
export class BidiClient {
  readonly events: BidiEvent[] = [];
  private nextId = 0;
  private readonly pending = new Map<number, {resolve: (v: any) => void; reject: (e: Error) => void}>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (message) => this.handle(JSON.parse(String(message.data))));
    socket.addEventListener('close', () => {
      for (const {reject} of this.pending.values()) {
        reject(new Error('The BiDi socket was closed'));
      }
    });
  }

  /** @returns A client of the BiDi socket at the URL, once it is open */
  static async connect(url: string): Promise<BidiClient> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), {once: true});
      socket.addEventListener('error', () => reject(new Error(`Cannot connect to ${url}`)), {once: true});
    });
    return new BidiClient(socket);
  }

  /** @returns The result of the command; rejects with the error that the server answers */
  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.nextId;
    const answer = new Promise<any>((resolve, reject) => this.pending.set(id, {resolve, reject}));
    this.socket.send(JSON.stringify({id, method, params}));
    return await answer;
  }

  /** @returns The first event of the method that fits, which may have come already */
  async waitForEvent(method: string, fits: (params: any) => boolean = () => true, timeoutMs = 20_000): Promise<any> {
    const findEvent = () => this.events.find((e) => e.method === method && fits(e.params));
    try {
      const found = await waitForCondition(findEvent, {waitMs: timeoutMs, intervalMs: 50});
      return found!.params;
    } catch (e) {
      if (!ConditionUnmetError.is(e)) {
        throw e;
      }
      const seen = [...new Set(this.events.map((event) => event.method))].join(', ') || 'none';
      throw new Error(`No ${method} event within ${timeoutMs} ms; the events were: ${seen}`, {cause: e});
    }
  }

  close(): void {
    this.socket.close();
  }

  private handle(message: {id?: number; type?: string; method?: string; params?: unknown; result?: unknown}): void {
    if (message.type === 'event' && message.method) {
      this.events.push({method: message.method, params: message.params});
      return;
    }
    const waiting = message.id === undefined ? undefined : this.pending.get(message.id);
    if (!waiting || message.id === undefined) {
      return;
    }
    this.pending.delete(message.id);
    if (message.type === 'error') {
      waiting.reject(new Error(JSON.stringify(message)));
    } else {
      waiting.resolve(message.result);
    }
  }
}
