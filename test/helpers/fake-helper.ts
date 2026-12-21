import {HelperRequestError} from '../../lib/helper/client.js';
import type {DisplayInfo} from '../../lib/helper/display.js';
import {HelperManager} from '../../lib/helper/manager.js';
import {ERROR_INVALID_PARAMS, ERROR_NOT_FOUND, PROTOCOL_VERSION} from '../../lib/helper/protocol.js';
import type {CompositorWindow} from '../../lib/helper/windows.js';

/**
 * @param width - The width that the picture reports
 * @param height - The height that the picture reports
 * @param variant - Makes two pictures of one size differ
 * @returns The bytes of a JPEG with a start-of-frame marker: enough to read its size, not to show it
 */
export function createFakeJpeg(width = 640, height = 480, variant = 0): Buffer {
  const frame = Buffer.alloc(17);
  frame.writeUInt16BE(17, 0); // the length of the segment, which counts these two bytes
  frame[2] = 8; // the precision
  frame.writeUInt16BE(height, 3);
  frame.writeUInt16BE(width, 5);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0]), frame, Buffer.from([0xff, variant & 0xff, 0xff, 0xd9])]);
}

/** Answers like the helper and records the requests; the `version` request is answered but not recorded */
export class FakeHelper {
  readonly requests: string[] = [];
  running = true;
  /** The keys that `input.key` holds, like the helper does */
  private readonly held = new Set<string>();
  /** The protocol version that `version` reports */
  protocol = PROTOCOL_VERSION;
  /** Makes the requests wait for this long before they are answered */
  delayMs = 0;
  /** The windows that `window.list` returns and `window.update` changes, as the compositor would */
  windows: CompositorWindow[] = [];
  /** Makes `window.update` with `activate` leave the window as it is, like a compositor that refuses the focus */
  refusesActivation = false;
  /** Makes `window.close` leave the window, like an application that asks about unsaved changes */
  refusesClose = false;
  /** The picture that a JPEG `capture.screenshot` returns; it may throw, as a compositor that fails would */
  takeJpeg: () => Buffer = () => createFakeJpeg();
  /** The parameters of the `capture.screenshot` requests */
  readonly screenshots: Record<string, unknown>[] = [];
  /** The text that `clipboard.setText` sets and `clipboard.getText` returns */
  clipboard = '';
  /** The monitors that `display.list` returns */
  displays: DisplayInfo[] = [];
  /** With a size, `input.pointerMove` refuses positions outside it, as the compositor would */
  screen: {width: number; height: number} | null = null;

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
    if (method === 'capture.screenshot') {
      this.screenshots.push(params);
      if (params.format === 'jpeg') {
        return {backend: 'fake', jpeg: this.takeJpeg().toString('base64')} as T;
      }
      return {backend: 'fake', png: 'iVBORw=='} as T;
    }
    if (method === 'clipboard.setText') {
      this.clipboard = String(params.text);
      return {backend: 'fake'} as T;
    }
    if (method === 'clipboard.getText') {
      return {backend: 'fake', text: this.clipboard} as T;
    }
    if (method === 'display.list') {
      return {displays: this.displays} as T;
    }
    if (method === 'window.list') {
      return {windows: this.windows.filter((w) => w.pid === params.pid)} as T;
    }
    if (method === 'window.update') {
      const window = this.windows.find((w) => w.id === params.id);
      if (!window) {
        throw new HelperRequestError('The window is gone', ERROR_NOT_FOUND);
      }
      for (const key of ['x', 'y', 'width', 'height'] as const) {
        if (typeof params[key] === 'number') {
          window.frame[key] = window.client[key] = params[key];
        }
      }
      for (const key of ['maximized', 'minimized', 'fullscreen'] as const) {
        if (typeof params[key] === 'boolean') {
          window[key] = params[key];
        }
      }
      if (params.activate === true && !this.refusesActivation) {
        for (const other of this.windows) {
          other.active = other === window;
        }
        window.minimized = false;
      }
      return {window} as T;
    }
    if (method === 'window.close') {
      const index = this.windows.findIndex((w) => w.id === params.id);
      if (index < 0) {
        throw new HelperRequestError('The window is gone', ERROR_NOT_FOUND);
      }
      if (!this.refusesClose) {
        this.windows.splice(index, 1);
      }
      return {closed: !this.refusesClose} as T;
    }
    if (method === 'input.button') {
      const key = `button ${String(params.button)}`;
      const changed = this.held.has(key) !== params.down;
      if (params.down) {
        this.held.add(key);
      } else {
        this.held.delete(key);
      }
      return {changed} as T;
    }
    if (method === 'input.pointerMove' && this.screen) {
      const {x, y} = params as {x: number; y: number};
      if (x < 0 || y < 0 || x >= this.screen.width || y >= this.screen.height) {
        throw new HelperRequestError('The position is outside the screen area', ERROR_INVALID_PARAMS);
      }
    }
    if (method === 'input.release') {
      this.held.clear();
    }
    if (method === 'input.key') {
      const key = String(params.code ?? params.char);
      const changed = this.held.has(key) !== params.down;
      if (params.down) {
        this.held.add(key);
      } else {
        this.held.delete(key);
      }
      return {changed} as T;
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
