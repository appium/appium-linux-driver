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
  /** Tells how many subscriptions to the units there are; more than before means that a client has joined */
  countSubscribers: () => number;
  log: AppiumLogger;
  /** Called once when the stream has ended and its last picture is done, for whatever reason */
  onEnded: (streamId: string) => void;
}

/**
 * One stream of JPEG pictures, which it republishes as `appium:mediaStream.*` BiDi events. It takes a picture at the
 * pace of the `fps` while a client is subscribed, and sends only the pictures that differ from the last one sent (or
 * the last one again after the idle heartbeat), so a screen that does not change costs no bandwidth. The pictures are
 * taken all the same: the helper cannot tell that the screen is the same before it has encoded it.
 */
export class MediaStream {
  readonly streamId = randomUUID();

  private seq = 0;
  private lastSent: Buffer | null = null;
  private lastSentAt = 0;
  private size: {width: number; height: number} | null = null;
  /** The units that clients missed since the last one that went out */
  private dropped = 0;
  /** What Appium said it skipped in the current episode of backpressure, so that a report adds only the news */
  private episodeDropped = 0;
  /** Whether Appium is skipping the units for a slow client */
  private congested = false;
  private subscriptions = 0;
  private announced = false;
  private stopped = false;
  private reported = false;
  private startedAt = 0;
  private loop: Promise<void> | null = null;
  private sleeping: {timer: NodeJS.Timeout; wake: () => void} | null = null;
  private signalStop: () => void = () => {};
  /** Settles when the stream stops, so that a picture that is being taken does not hold the stop back */
  private readonly stopSignal = new Promise<null>((resolve) => {
    this.signalStop = () => resolve(null);
  });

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
    const first = await this.takePicture();
    if (first === null || this.stopped) {
      throw new Error('The stream was stopped while it was starting');
    }
    this.startedAt = Date.now();
    this.size = readJpegSize(first);
    this.deps.emitter.on(BIDI_BACKPRESSURE_EVENT_NAME, this.handleBackpressure);
    this.announced = true;
    this.deps.emit({method: MEDIA_STARTED_EVENT, params: {...this.describe()}});
    // The Android drivers tell the size of a JPEG stream this way, so a client that reads theirs reads this one
    if (this.size) {
      this.deps.emit({method: MEDIA_FORMAT_CHANGED_EVENT, params: {streamId: this.streamId, ...this.size}});
    }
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
      if (this.deps.countSubscribers() > 0) {
        try {
          const frame = await this.takePicture();
          if (frame) {
            this.publish(frame);
          }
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
        this.subscriptions = 0;
      }
      // A picture that took longer than the interval is followed by a pause, in which the helper answers other requests
      const wait = (this.congested ? interval * CONGESTED_SLOWDOWN : interval) - (Date.now() - begun);
      await this.sleep(wait > 0 ? wait : MIN_IDLE_GAP_MS);
    }
    this.finish(reason);
    this.report();
  }

  /** @returns The next picture; null if the stream stopped meanwhile, in which case the picture is given up on */
  private async takePicture(): Promise<Buffer | null> {
    const pending = this.source(this.options);
    void Promise.allSettled([pending]); // a picture that is given up on may fail unseen
    return await Promise.race([pending, this.stopSignal]);
  }

  /** Sends the picture if it is news: it differs from the last one, a client has just subscribed, or the heartbeat is due */
  private publish(frame: Buffer): void {
    if (this.stopped) {
      return;
    }
    this.updateSize(frame);
    const count = this.deps.countSubscribers();
    // A client that joins gets a picture at once, also if the screen has not changed
    const joined = count > this.subscriptions;
    this.subscriptions = count;
    if (count === 0) {
      return;
    }
    const now = Date.now();
    const {idleHeartbeatMs} = this.options;
    const idle = idleHeartbeatMs > 0 && now - this.lastSentAt >= idleHeartbeatMs;
    // While Appium skips the units, an unchanged picture may be one that was skipped, so it goes out again
    if (!joined && !idle && !this.congested && this.lastSent?.equals(frame)) {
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

  /** Remembers the size of the picture, and tells the clients if it changed (the screen was turned) */
  private updateSize(frame: Buffer): void {
    const size = readJpegSize(frame);
    if (!size || (size.width === this.size?.width && size.height === this.size?.height)) {
      return;
    }
    this.size = size;
    this.deps.emit({method: MEDIA_FORMAT_CHANGED_EVENT, params: {streamId: this.streamId, ...size}});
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
    this.signalStop();
    if (this.sleeping) {
      clearTimeout(this.sleeping.timer);
      this.sleeping.wake();
      this.sleeping = null;
    }
    this.deps.emitter.off(BIDI_BACKPRESSURE_EVENT_NAME, this.handleBackpressure);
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

  private readonly handleBackpressure = (event: BiDiBackpressureEvent): void => {
    if (event.method !== MEDIA_UNITS_EVENT) {
      return;
    }
    // The count of an episode only grows and is repeated by the events that follow, so report what is new
    if (event.dropped < this.episodeDropped) {
      this.episodeDropped = 0;
    }
    this.dropped += event.dropped - this.episodeDropped;
    this.episodeDropped = event.dropped;
    this.congested = event.state === 'dropping';
    if (!this.congested) {
      this.episodeDropped = 0;
    }
    this.deps.log.debug(`BiDi backpressure for stream ${this.streamId}: ${event.state} (dropped=${event.dropped})`);
  };
}

/** The pictures that may fail one after another before the stream gives up; one failure is a glitch of the compositor */
const MAX_CONSECUTIVE_FAILURES = 5;
/** While Appium skips the units, the pictures are taken this many times slower: nobody receives the ones in between */
const CONGESTED_SLOWDOWN = 4;
/** In milliseconds: the least pause after a picture that took longer than its interval */
const MIN_IDLE_GAP_MS = 50;
