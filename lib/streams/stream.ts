import {randomUUID} from 'node:crypto';
import type {EventEmitter} from 'node:events';

import type {AppiumLogger, BiDiBackpressureEvent, BiDiEvent, BiDiEventDelivery} from '@appium/types';

import {
  BIDI_BACKPRESSURE_EVENT_NAME,
  CONGESTED_PROBE_MS,
  CONGESTED_SLOWDOWN,
  MEDIA_ENDED_EVENT,
  MEDIA_FORMAT_CHANGED_EVENT,
  MEDIA_STARTED_EVENT,
  MEDIA_STREAM_MODULE,
  MEDIA_UNITS_EVENT,
  TICK_MS,
} from './constants.js';
import type {
  MediaControls,
  MediaFeed,
  MediaFormat,
  MediaSink,
  MediaStreamInfo,
  MediaStreamOptions,
  MediaTrack,
  MediaUnit,
  WireUnit,
} from './types.js';

/** What a stream needs of its session */
export interface MediaStreamDeps {
  /** Hands an event to the BiDi clients that are subscribed to it */
  emit: (event: BiDiEvent) => void;
  /** The emitter that Appium reports the skipped events on */
  emitter: EventEmitter;
  /**
   * Tells whether any client receives the units. The units carry no context, so only a subscription for all contexts
   * does. Appium lists each context once, whoever subscribed to it, so a second client with the same contexts cannot
   * be told from the first.
   */
  hasSubscribers: () => boolean;
  log: AppiumLogger;
  /** Called once when the stream has ended, for whatever reason, and its feed is done */
  onEnded: (streamId: string) => void;
}

/**
 * How Appium is to treat the events of a unit, by its track: a picture stands alone, so a slow client may skip it; a unit
 * of video depends on the ones before it, so after one is skipped the rest are too until a keyframe (a sync point); a unit
 * of audio is never skipped.
 *
 * @param unit - The unit
 * @param streamId - The stream, which names the chain of the video units
 */
export function getDelivery(unit: Pick<MediaUnit, 'track' | 'key'>, streamId: string): BiDiEventDelivery {
  switch (unit.track) {
    case 'audio':
      return {policy: 'reliable'};
    case 'video':
      return {policy: 'droppable', chain: `${streamId}:video`, syncPoint: unit.key};
    default:
      return {policy: 'droppable'};
  }
}

/**
 * One stream: takes the units that its feed makes and republishes them as `appium:mediaStream.*` BiDi events. It sends
 * only the pictures that differ from the last one sent (and the last one again after the idle heartbeat, and to a client
 * that has just subscribed), so a screen that does not change costs no bandwidth, and sends fewer while Appium skips
 * the units.
 */
export class MediaStream {
  readonly streamId = randomUUID();

  private readonly seqs = new Map<MediaTrack, number>();
  /** The newest picture, sent or not, which a client that comes later or the heartbeat gets */
  private last: MediaUnit | null = null;
  private lastAt = 0;
  private lastSentData: Buffer | null = null;
  private lastSentAt = 0;
  private size: {width: number; height: number} | null = null;
  /** The units that clients missed since the last one that went out */
  private dropped = 0;
  /** What Appium said it skipped in the current episode of backpressure, so that a report adds only the news */
  private episodeDropped = 0;
  /** Whether Appium is skipping the units for a slow client */
  private congested = false;
  private subscribed = false;
  private announced = false;
  private stopped = false;
  private reported = false;
  private timer: NodeJS.Timeout | null = null;
  private settling: Promise<void> | null = null;
  /** What the feed delivers while the stream starts, until `started` has been announced */
  private startQueue: (() => void)[] | null = null;

  private readonly sink: MediaSink = {
    onUnit: (unit) => this.run(() => this.accept(unit)),
    onFormat: (format) => this.run(() => this.acceptFormat(format)),
    onEnd: (reason) => this.run(() => this.endByFeed(reason)),
  };
  private readonly controls: MediaControls = {
    hasSubscribers: () => this.deps.hasSubscribers(),
    isCongested: () => this.congested,
  };

  /**
   * @param options - The resolved options of the stream
   * @param feed - Makes the units
   * @param deps - What the session gives the stream
   */
  constructor(
    private readonly options: MediaStreamOptions,
    private readonly feed: MediaFeed,
    private readonly deps: MediaStreamDeps,
  ) {}

  /** @returns Whether the stream has been told to stop, which it may still be finishing */
  get isStopped(): boolean {
    return this.stopped;
  }

  /**
   * Starts the feed, which proves that the screen can be taken and tells the size, and announces the stream.
   *
   * @returns What the client needs to read the units
   * @throws {FeedUnavailableError} If the feed cannot work here
   * @throws {Error} If the feed fails to start, or the stream was stopped meanwhile
   */
  async start(): Promise<MediaStreamInfo> {
    if (this.stopped) {
      throw new Error('The stream was stopped before it started');
    }
    this.startQueue = [];
    let size: {width: number; height: number};
    try {
      size = await this.feed.start(this.sink, this.controls);
    } catch (e) {
      this.startQueue = null;
      throw e;
    }
    if (this.stopped) {
      this.startQueue = null;
      throw new Error('The stream was stopped while it was starting');
    }
    this.size = size.width > 0 && size.height > 0 ? size : null;
    this.deps.emitter.on(BIDI_BACKPRESSURE_EVENT_NAME, this.handleBackpressure);
    this.announced = true;
    this.deps.emit({method: MEDIA_STARTED_EVENT, params: {...this.describe()}});
    // The Android drivers tell the size of a JPEG stream this way, so a client that reads theirs reads this one
    if (this.size) {
      this.deps.emit({method: MEDIA_FORMAT_CHANGED_EVENT, params: {streamId: this.streamId, ...this.size}});
    }
    const queued = this.startQueue;
    this.startQueue = null;
    for (const deliver of queued) {
      deliver();
    }
    if (!this.stopped) {
      this.timer = setInterval(() => this.tick(), TICK_MS);
    }
    if (!this.stopped && !this.deps.hasSubscribers()) {
      void this.feed.setActive?.(false);
    } else {
      this.subscribed = this.deps.hasSubscribers();
    }
    return this.describe();
  }

  /**
   * Stops the stream and waits for its feed to be done; does nothing if it has stopped. Never rejects.
   *
   * @param reason - What the `ended` event tells
   */
  async stop(reason = 'stopped'): Promise<void> {
    this.finish(reason);
    await this.settle();
  }

  private describe(): MediaStreamInfo {
    return {
      streamId: this.streamId,
      kind: 'jpeg',
      tracks: ['jpeg'],
      codec: 'jpeg',
      event: MEDIA_STREAM_MODULE,
      capture: this.feed.capture,
      width: this.size?.width ?? 0,
      height: this.size?.height ?? 0,
    };
  }

  /** Runs what the feed delivers: at once, or after `started` if the stream is starting */
  private run(deliver: () => void): void {
    if (this.startQueue) {
      this.startQueue.push(deliver);
    } else {
      deliver();
    }
  }

  private accept(unit: MediaUnit): void {
    if (this.stopped) {
      return;
    }
    if (unit.track !== 'jpeg') {
      // A track that is not pictures (video, audio) is not thinned out here: its units depend on each other
      this.send(unit, Date.now());
      return;
    }
    const {joined} = this.refreshSubscription();
    this.last = unit;
    this.lastAt = Date.now();
    if (!this.subscribed) {
      return;
    }
    const now = Date.now();
    // While Appium skips the units, fewer are offered: nobody receives the ones in between
    const gap = this.congested ? (1000 / this.options.fps) * CONGESTED_SLOWDOWN : 0;
    if (!joined && now - this.lastSentAt < gap) {
      return;
    }
    // A picture that equals the last one gives the client nothing, unless the last may be one that was skipped
    const probe = this.congested && now - this.lastSentAt >= CONGESTED_PROBE_MS;
    if (!joined && !probe && this.lastSentData?.equals(unit.data)) {
      return;
    }
    this.send(unit, now);
  }

  private acceptFormat(format: MediaFormat): void {
    if (this.stopped || format.track !== 'jpeg') {
      return;
    }
    if (this.size?.width === format.width && this.size?.height === format.height) {
      return;
    }
    this.size = {width: format.width, height: format.height};
    this.deps.emit({method: MEDIA_FORMAT_CHANGED_EVENT, params: {streamId: this.streamId, ...this.size}});
  }

  /** The feed ended by itself: tell the clients, and let the session know once the feed is done */
  private endByFeed(reason: string): void {
    this.finish(reason);
    void this.settle();
  }

  /** Looks at who receives the stream, and sends the last picture to a client that came, or again if it is time */
  private tick(): void {
    if (this.stopped) {
      return;
    }
    const {joined} = this.refreshSubscription();
    if (!this.subscribed || !this.last) {
      return;
    }
    const now = Date.now();
    const quiet = now - this.lastSentAt;
    const {idleHeartbeatMs} = this.options;
    const idle = (idleHeartbeatMs > 0 && quiet >= idleHeartbeatMs) || (this.congested && quiet >= CONGESTED_PROBE_MS);
    if (joined || idle) {
      // Same clock as the feed: the time of the unit, and what passed since it came
      this.send({...this.last, ts: this.last.ts + (now - this.lastAt) * 1000}, now);
    }
  }

  /** @returns Whether a client has subscribed since the last look; tells the feed when nobody or somebody receives */
  private refreshSubscription(): {joined: boolean} {
    const subscribed = this.deps.hasSubscribers();
    const joined = subscribed && !this.subscribed;
    if (subscribed !== this.subscribed) {
      this.subscribed = subscribed;
      void this.feed.setActive?.(subscribed);
    }
    return {joined};
  }

  private send(unit: MediaUnit, now: number): void {
    this.lastSentData = unit.data;
    this.lastSentAt = now;
    const seq = this.seqs.get(unit.track) ?? 0;
    this.seqs.set(unit.track, seq + 1);
    const wire: WireUnit = {
      track: unit.track,
      seq,
      ts: unit.ts,
      key: unit.key,
      data: unit.data.toString('base64'),
    };
    const dropped = this.dropped;
    this.dropped = 0;
    this.deps.emit({
      method: MEDIA_UNITS_EVENT,
      params: {streamId: this.streamId, units: [wire], dropped},
      delivery: getDelivery(unit, this.streamId),
    });
  }

  /** Ends the stream once: stops the timer and announces the end to the clients */
  private finish(reason: string): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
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

  /** Stops the feed, once, and tells the session that nothing of the stream runs anymore */
  private settle(): Promise<void> {
    this.settling ??= (async () => {
      await this.feed.stop();
      if (!this.reported) {
        this.reported = true;
        this.deps.onEnded(this.streamId);
      }
    })();
    return this.settling;
  }

  private readonly handleBackpressure = (event: BiDiBackpressureEvent): void => {
    if (event.method !== MEDIA_UNITS_EVENT) {
      return;
    }
    // Best effort: Appium reports while it admits or skips a unit, after this one has been read, so the count comes
    // with a later unit, and with none if the skipped ones were the last. The `seq` of the units shows every gap.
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
