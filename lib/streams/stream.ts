import {randomUUID} from 'node:crypto';
import type {EventEmitter} from 'node:events';

import type {AppiumLogger, BiDiBackpressureEvent, BiDiEvent} from '@appium/types';

import {
  BIDI_BACKPRESSURE_EVENT_NAME,
  MEDIA_ENDED_EVENT,
  MEDIA_FORMAT_CHANGED_EVENT,
  MEDIA_STARTED_EVENT,
  MEDIA_STREAM_MODULE,
  MEDIA_UNITS_EVENT,
} from './constants.js';
import {readJpegSize} from './jpeg.js';
import type {FrameSource, MediaStreamInfo, MediaStreamOptions, WireUnit} from './types.js';

/** What a stream needs of its session */
export interface MediaStreamDeps {
  /** Hands an event to the BiDi clients that are subscribed to it */
  emit: (event: BiDiEvent) => void;
  /** The emitter that Appium reports the skipped events on */
  emitter: EventEmitter;
  /** Tells whether any client is subscribed to the units */
  hasSubscribers: () => boolean;
  log: AppiumLogger;
  /** Called once when the stream has ended and its last picture is done, for whatever reason */
  onEnded: (streamId: string) => void;
}

/**
 * One stream of JPEG pictures, which it republishes as `appium:mediaStream.*` BiDi events. It takes a picture at the
 * pace of the `fps` while a client is subscribed, and sends only the pictures that differ from the last one sent (or
 * the last one again after the idle heartbeat), so a screen that does not change costs next to nothing.
 */
export class MediaStream {
  readonly streamId = randomUUID();

  private seq = 0;
  private lastSent: Buffer | null = null;
  private lastSentAt = 0;
  private size: {width: number; height: number} | null = null;
  private dropped = 0;
  private wasSubscribed = false;
  private announced = false;
  private stopped = false;
  private reported = false;
  private startedAt = 0;
  private loop: Promise<void> | null = null;
  private sleeping: {timer: NodeJS.Timeout; wake: () => void} | null = null;

  /**
   * @param options - The resolved options of the stream
   * @param source - Takes the pictures
   * @param deps - What the session gives the stream
   */
  constructor(
    private readonly options: MediaStreamOptions,
    private readonly source: FrameSource,
    private readonly deps: MediaStreamDeps,
  ) {}

  /** @returns Whether the stream has been told to stop, which it may still be finishing */
  get isStopped(): boolean {
    return this.stopped;
  }

  /**
   * Takes the first picture, which proves that the screen can be taken and tells the size, and starts the stream.
   *
   * @returns What the client needs to read the units
   * @throws {Error} If the first picture cannot be taken, or the stream was stopped meanwhile
   */
  async start(): Promise<MediaStreamInfo> {
    if (this.stopped) {
      throw new Error('The stream was stopped before it started');
    }
    const first = await this.source(this.options);
    if (this.stopped) {
      throw new Error('The stream was stopped while it was starting');
    }
    this.startedAt = Date.now();
    this.updateSize(first);
    this.deps.emitter.on(BIDI_BACKPRESSURE_EVENT_NAME, this.onBackpressure);
    this.announced = true;
    this.deps.emit({method: MEDIA_STARTED_EVENT, params: {...this.describe()}});
    this.publish(first);
    this.loop = this.run();
    return this.describe();
  }

  /** Stops the stream and waits for its last picture to be done; does nothing if it has stopped. Never rejects. */
  async stop(reason = 'stopped'): Promise<void> {
    this.finish(reason);
    await this.loop?.catch(() => {});
    this.report();
  }

  private describe(): MediaStreamInfo {
    return {
      streamId: this.streamId,
      kind: 'jpeg',
      tracks: ['jpeg'],
      codec: 'jpeg',
      event: MEDIA_STREAM_MODULE,
      width: this.size?.width ?? 0,
      height: this.size?.height ?? 0,
    };
  }

  /** Takes a picture each interval while somebody listens, until the stream stops or the screen cannot be taken */
  private async run(): Promise<void> {
    const interval = 1000 / this.options.fps;
    let failures = 0;
    let reason = 'ended';
    while (!this.stopped) {
      const begun = Date.now();
      if (this.deps.hasSubscribers()) {
        try {
          this.publish(await this.source(this.options));
          failures = 0;
        } catch (e) {
          failures += 1;
          if (!this.stopped && failures >= MAX_CONSECUTIVE_FAILURES) {
            reason = `error: ${(e as Error).message}`;
            break;
          }
          this.deps.log.debug(`Cannot take a picture for stream ${this.streamId}: ${(e as Error).message}`);
        }
      } else {
        this.wasSubscribed = false;
      }
      await this.sleep(Math.max(0, interval - (Date.now() - begun)));
    }
    this.finish(reason);
    this.report();
  }

  /** Sends the picture if it is news: it differs from the last one, a client has just subscribed, or the heartbeat is due */
  private publish(frame: Buffer): void {
    if (this.stopped) {
      return;
    }
    this.updateSize(frame);
    const subscribed = this.deps.hasSubscribers();
    const joined = subscribed && !this.wasSubscribed;
    this.wasSubscribed = subscribed;
    if (!subscribed) {
      return;
    }
    const now = Date.now();
    const {idleHeartbeatMs} = this.options;
    const idle = idleHeartbeatMs > 0 && now - this.lastSentAt >= idleHeartbeatMs;
    if (!joined && !idle && this.lastSent?.equals(frame)) {
      return;
    }
    this.lastSent = frame;
    this.lastSentAt = now;
    const unit: WireUnit = {
      track: 'jpeg',
      seq: this.seq++,
      ts: (now - this.startedAt) * 1000,
      key: true,
      data: frame.toString('base64'),
    };
    const dropped = this.dropped;
    this.dropped = 0;
    this.deps.emit({
      method: MEDIA_UNITS_EVENT,
      params: {streamId: this.streamId, units: [unit], dropped},
      // Each picture stands alone, so a client that is too slow may skip any of them
      delivery: {policy: 'droppable'},
    });
  }

  /** Remembers the size of the picture, and tells the clients if it changed after the start (the screen was turned) */
  private updateSize(frame: Buffer): void {
    const size = readJpegSize(frame);
    if (!size || (size.width === this.size?.width && size.height === this.size?.height)) {
      return;
    }
    const isFirst = this.size === null;
    this.size = size;
    if (!isFirst) {
      this.deps.emit({method: MEDIA_FORMAT_CHANGED_EVENT, params: {streamId: this.streamId, ...size}});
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

  /** Ends the stream once: wakes the loop and announces the end to the clients */
  private finish(reason: string): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (this.sleeping) {
      clearTimeout(this.sleeping.timer);
      this.sleeping.wake();
      this.sleeping = null;
    }
    this.deps.emitter.off(BIDI_BACKPRESSURE_EVENT_NAME, this.onBackpressure);
    if (this.announced) {
      try {
        this.deps.emit({method: MEDIA_ENDED_EVENT, params: {streamId: this.streamId, reason}});
      } catch (e) {
        this.deps.log.warn(`Cannot announce the end of stream ${this.streamId}: ${(e as Error).message}`);
      }
    }
  }

  /** Tells the session, once, that nothing of the stream runs anymore */
  private report(): void {
    if (!this.reported) {
      this.reported = true;
      this.deps.onEnded(this.streamId);
    }
  }

  private readonly onBackpressure = (event: BiDiBackpressureEvent): void => {
    if (event.method !== MEDIA_UNITS_EVENT) {
      return;
    }
    this.dropped = Math.max(this.dropped, event.dropped);
    this.deps.log.debug(`BiDi backpressure for stream ${this.streamId}: ${event.state} (dropped=${event.dropped})`);
  };
}

/** The pictures that may fail one after another before the stream gives up; one failure is a glitch of the compositor */
const MAX_CONSECUTIVE_FAILURES = 5;
