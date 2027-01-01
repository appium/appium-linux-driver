import type {AppiumLogger} from '@appium/types';
import {sleep} from 'asyncbox';
import type {CancellablePromise} from 'asyncbox';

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
  private resting: CancellablePromise | null = null;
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
    this.startedAt = performance.now();
    const size = readJpegSize(first);
    this.deliver(sink, first, size);
    this.loop = this.run(sink, controls, size);
    return size ?? {width: 0, height: 0};
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const abandon of this.abandoners) {
      abandon();
    }
    this.resting?.cancel();
    await this.loop?.catch(() => {});
  }

  /** Takes a picture each interval while somebody listens, until the feed stops or the screen cannot be taken */
  private async run(
    sink: MediaSink,
    controls: MediaControls,
    initialSize: {width: number; height: number} | null,
  ): Promise<void> {
    const interval = 1000 / this.options.fps;
    let failures = 0;
    let size: {width: number; height: number} | null = initialSize;
    while (!this.stopped) {
      const begun = performance.now();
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
      const taken = performance.now() - begun;
      const cycle = controls.isCongested() ? Math.max(interval, taken) * CONGESTED_SLOWDOWN : interval;
      await this.rest(Math.max(cycle - taken, taken * MIN_REST_RATIO));
    }
  }

  /** Hands a picture to the sink, with its size if that is news */
  private deliver(sink: MediaSink, data: Buffer, news: {width: number; height: number} | null): void {
    if (news) {
      sink.onFormat({track: 'jpeg', ...news});
    }
    sink.onUnit({
      track: 'jpeg',
      seq: this.seq++,
      ts: Math.round((performance.now() - this.startedAt) * 1000),
      key: true,
      data,
    });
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

  /** Waits `ms`, or until the feed stops */
  private async rest(ms: number): Promise<void> {
    if (!this.stopped) {
      this.resting = sleep({ms, cancelError: null});
      await this.resting;
    }
  }
}

function isSameSize(a: {width: number; height: number}, b: {width: number; height: number} | null): boolean {
  return b !== null && a.width === b.width && a.height === b.height;
}

/** @returns The size from the first start-of-frame marker of a JPEG; null if there is none */
export function readJpegSize(buf: Buffer): {width: number; height: number} | null {
  if (buf.length < 2 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return null;
  }
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) {
      return null;
    }
    // Skip any number of 0xFF fill bytes before the marker byte (ITU-T T.81 §B.1.1.2)
    while (i < buf.length && buf[i] === 0xff) {
      i++;
    }
    if (i >= buf.length) {
      return null;
    }
    const marker = buf[i++];
    // Stop at SOS (0xDA) or EOI (0xD9); no frame header follows entropy-coded scan data
    if (marker === 0xda || marker === 0xd9) {
      return null;
    }
    // Standalone markers without a length field: TEM (0x01), RST0..RST7 (0xD0..0xD7), SOI (0xD8)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    if (i + 2 > buf.length) {
      return null;
    }
    const segmentLength = buf.readUInt16BE(i);
    if (segmentLength < 2 || i + segmentLength > buf.length) {
      return null;
    }
    // SOF0..SOF15 except DHT (0xC4), JPG (0xC8), and DAC (0xCC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      // SOF segment layout: length (2), precision (1), height (2), width (2)
      if (segmentLength < 7) {
        return null;
      }
      return {height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5)};
    }
    i += segmentLength;
  }
  return null;
}
