import type {AppiumLogger} from '@appium/types';

import {CONGESTED_SLOWDOWN} from './constants.js';
import type {FrameSource, MediaControls, MediaFeed, MediaSink, MediaStreamOptions} from './types.js';

/** The pictures that may fail one after another before the feed gives up; one failure is a glitch of the compositor */
const MAX_CONSECUTIVE_FAILURES = 5;
/** The least rest of the helper after a picture, in the time that the picture took, so that it is idle at least a fifth of the time */
const MIN_REST_RATIO = 0.25;

/**
 * Takes a screenshot after another, at most `fps` in a second and only while somebody receives them. It works wherever
 * screenshots do, which makes it the feed that the others fall back to.
 */
export class PollingFeed implements MediaFeed {
  readonly capture = 'screenshots';

  private stopped = false;
  private loop: Promise<void> | null = null;
  private sleeping: {timer: NodeJS.Timeout; wake: () => void} | null = null;
  private startedAt = 0;
  private seq = 0;
  /** Gives up the pictures that are being taken; a picture is in it only until it is taken */
  private readonly abandoners = new Set<() => void>();

  /**
   * @param source - Takes the pictures
   * @param options - The resolved options of the stream
   * @param log - The log of the session
   */
  constructor(
    private readonly source: FrameSource,
    private readonly options: MediaStreamOptions,
    private readonly log: AppiumLogger,
  ) {}

  async start(sink: MediaSink, controls: MediaControls): Promise<{width: number; height: number}> {
    // The first picture proves that the screen can be taken, whether anybody receives it yet or not
    const first = await this.takePicture();
    if (first === null || this.stopped) {
      throw new Error('The stream was stopped while it was starting');
    }
    this.startedAt = Date.now();
    const size = readJpegSize(first);
    this.deliver(sink, first, size);
    this.loop = this.run(sink, controls);
    return size ?? {width: 0, height: 0};
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const abandon of this.abandoners) {
      abandon();
    }
    if (this.sleeping) {
      clearTimeout(this.sleeping.timer);
      this.sleeping.wake();
      this.sleeping = null;
    }
    await this.loop?.catch(() => {});
  }

  /** Takes a picture each interval while somebody listens, until the feed stops or the screen cannot be taken */
  private async run(sink: MediaSink, controls: MediaControls): Promise<void> {
    const interval = 1000 / this.options.fps;
    let failures = 0;
    let size: {width: number; height: number} | null = null;
    while (!this.stopped) {
      const begun = Date.now();
      if (controls.hasSubscribers()) {
        try {
          const frame = await this.takePicture();
          if (frame) {
            const next = readJpegSize(frame);
            this.deliver(sink, frame, next && !isSameSize(next, size) ? next : null);
            size = next ?? size;
          }
          failures = 0;
        } catch (e) {
          failures += 1;
          if (!this.stopped && failures >= MAX_CONSECUTIVE_FAILURES) {
            sink.onEnd(`error: ${(e as Error).message}`);
            return;
          }
          this.log.debug(`Cannot take a picture: ${(e as Error).message}`);
        }
      }
      // A picture that took longer than the interval is followed by a rest, in which the helper is not asked for another
      const taken = Date.now() - begun;
      const cycle = controls.isCongested() ? Math.max(interval, taken) * CONGESTED_SLOWDOWN : interval;
      await this.sleep(Math.max(cycle - taken, taken * MIN_REST_RATIO));
    }
  }

  /** Hands a picture to the sink, with its size if that is news */
  private deliver(sink: MediaSink, data: Buffer, news: {width: number; height: number} | null): void {
    if (news) {
      sink.onFormat({track: 'jpeg', ...news});
    }
    sink.onUnit({track: 'jpeg', seq: this.seq++, ts: (Date.now() - this.startedAt) * 1000, key: true, data});
  }

  /**
   * @returns The next picture; null if the feed stopped meanwhile, in which case the picture is given up on. The race
   *   is against a promise of its own that goes when the picture is taken: one that outlived it would keep the picture,
   *   and so every picture of the stream, until the stream ends.
   */
  private async takePicture(): Promise<Buffer | null> {
    if (this.stopped) {
      return null;
    }
    const pending = this.source(this.options);
    void Promise.allSettled([pending]); // a picture that is given up on may fail unseen
    let abandon: () => void = () => {};
    const abandoned = new Promise<null>((resolve) => {
      abandon = () => resolve(null);
    });
    this.abandoners.add(abandon);
    try {
      return await Promise.race([pending, abandoned]);
    } finally {
      this.abandoners.delete(abandon);
    }
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.sleeping = null;
        resolve();
      }, ms);
      this.sleeping = {timer, wake: resolve};
    });
  }
}

function isSameSize(a: {width: number; height: number}, b: {width: number; height: number} | null): boolean {
  return b !== null && a.width === b.width && a.height === b.height;
}

/** @returns The size from the first start-of-frame marker of a JPEG; null if there is none */
function readJpegSize(buf: Buffer): {width: number; height: number} | null {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      return null;
    }
    const marker = buf[i + 1];
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return {height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7)};
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}
