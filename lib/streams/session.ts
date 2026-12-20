import type {EventEmitter} from 'node:events';

import type {AppiumLogger, BiDiEvent, BidiEventMap} from '@appium/types';
import {errors} from 'appium/driver.js';

import {
  BIDI_EVENT_NAME,
  DEFAULT_BATCH_MS,
  DEFAULT_FPS,
  DEFAULT_IDLE_HEARTBEAT_MS,
  DEFAULT_QUALITY,
  DEFAULT_SCALE,
  DEFAULT_VIDEO_FPS,
  MAX_BATCH_MS,
  MAX_BITRATE,
  MAX_FPS,
  MAX_IDLE_HEARTBEAT_MS,
  MEDIA_STREAM_MODULE,
  MIN_BITRATE,
  MIN_IDLE_HEARTBEAT_MS,
} from './constants.js';
import {MediaStream} from './stream.js';
import type {MediaStreamDeps} from './stream.js';
import {FeedUnavailableError} from './types.js';
import type {MediaFeedFactory, MediaStreamInfo, MediaStreamOptions, StartMediaStreamOptions} from './types.js';

/** The BiDi events that the streams emit; a driver declares them as its `newBidiEvents` */
export const MEDIA_STREAM_BIDI_EVENTS: BidiEventMap = {
  [MEDIA_STREAM_MODULE]: {started: {}, formatChanged: {}, units: {}, ended: {}},
};

/**
 * The media streams of a session. Only one stream runs at a time, of either kind, as every stream takes the screen.
 */
export class MediaStreamSession {
  private readonly streams = new Map<string, MediaStream>();
  private readonly endedIds = new Set<string>();
  private closed = false;

  /** @param host - The driver, for the log and the BiDi subscriptions of the session */
  constructor(private readonly host: MediaStreamHost) {}

  /**
   * Starts a stream of pictures or video as `appium:mediaStream.*` BiDi events. The client subscribes to `appium:mediaStream`
   * before it calls this, as the first events come at once.
   *
   * @param options - What the client asked for
   * @param feeds - Make the feeds that can make the units of that kind, the best first: the next is tried if a feed cannot work here
   * @returns The id of the stream, and what the client needs to read it
   * @throws {errors.InvalidArgumentError} If an option is out of range, or a stream is running already
   * @throws {errors.NoSuchDriverError} If the session was deleted while the stream was starting
   * @throws {errors.UnsupportedOperationError} If no feed can work here
   * @throws {Error} If the first picture cannot be taken
   */
  async start(options: StartMediaStreamOptions, feeds: MediaFeedFactory[]): Promise<MediaStreamInfo> {
    const resolved = resolveOptions(options);
    // A stream that is still stopping finishes first, but a picture that it gave up on may still be in the helper
    for (const stopping of [...this.streams.values()].filter((s) => s.isStopped)) {
      await stopping.stop();
    }
    for (const [index, makeFeed] of feeds.entries()) {
      this.assertCanStart();
      // No await between the check above and the registration below, or two starts could both pass
      const stream = new MediaStream(resolved, makeFeed(resolved), this.buildDeps());
      this.streams.set(stream.streamId, stream);
      try {
        return await stream.start();
      } catch (e) {
        await stream.stop('failed to start');
        if (this.closed) {
          throw new errors.NoSuchDriverError('The session was deleted while the media stream was starting');
        }
        if (!(e instanceof FeedUnavailableError)) {
          throw e;
        }
        if (index === feeds.length - 1) {
          throw new errors.UnsupportedOperationError(`The screen cannot be streamed: ${e.message}`);
        }
        this.host.log.info(`The stream cannot use this way to take the screen (${e.message}); trying another`);
      }
    }
    throw new errors.UnsupportedOperationError('The screen cannot be streamed: there is no way to take it');
  }

  /**
   * Stops a stream and waits until it is done, also if it was stopping already. Stopping one that has ended does nothing.
   *
   * @param streamId - The id that `start` returned
   * @throws {errors.InvalidArgumentError} If the id is not one of this session
   */
  async stop(streamId: string): Promise<void> {
    const stream = this.streams.get(streamId);
    if (stream) {
      await stream.stop();
    } else if (!this.endedIds.has(streamId)) {
      throw new errors.InvalidArgumentError(`Unknown media stream id '${String(streamId)}'`);
    }
  }

  /** Stops all streams, also those that are stopping, and refuses the starts that wait; for the end of the session */
  async stopAll(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.streams.values()].map((s) => s.stop('session ended')));
  }

  private assertCanStart(): void {
    if (this.closed) {
      throw new errors.NoSuchDriverError('The session was deleted while the media stream was starting');
    }
    if (this.streams.size > 0) {
      throw new errors.InvalidArgumentError('A media stream is already running in this session');
    }
  }

  private buildDeps(): MediaStreamDeps {
    return {
      emit: (event) => this.emit(event),
      emitter: this.host.eventEmitter,
      hasSubscribers: () => hasGlobalSubscription(this.host.bidiEventSubs, `${MEDIA_STREAM_MODULE}.units`),
      log: this.host.log,
      onEnded: (id) => {
        this.streams.delete(id);
        this.endedIds.add(id);
      },
    };
  }

  /** Hands the event to the clients that are subscribed to it; the others get nothing */
  private emit(event: BiDiEvent): void {
    if (hasGlobalSubscription(this.host.bidiEventSubs, event.method)) {
      this.host.eventEmitter.emit(BIDI_EVENT_NAME, event);
    }
  }
}

/** What the streams read of the driver */
interface MediaStreamHost {
  readonly log: AppiumLogger;
  readonly eventEmitter: EventEmitter;
  /** The BiDi subscriptions of the session, by event or module name, with the contexts of each */
  readonly bidiEventSubs: Record<string, string[]>;
}

/**
 * @returns Whether the event, or its whole module, is subscribed for all contexts, which the empty context stands for.
 *   Appium delivers an event without a context only to those, and the events of the streams have none.
 */
function hasGlobalSubscription(subscriptions: Record<string, string[]>, method: string): boolean {
  return [method, method.split('.')[0]].some((name) => subscriptions[name]?.includes('') ?? false);
}

/**
 * @returns The options with the defaults filled in
 * @throws {errors.InvalidArgumentError} If an option is not a number in its range
 */
function resolveOptions(options: StartMediaStreamOptions): MediaStreamOptions {
  const kind = options.kind ?? 'jpeg';
  const isVideo = kind === 'video';
  const resolved = {
    kind,
    fps: options.fps ?? (isVideo ? DEFAULT_VIDEO_FPS : DEFAULT_FPS),
    quality: options.quality ?? DEFAULT_QUALITY,
    scale: options.scale ?? DEFAULT_SCALE,
    // Left out, the streamer chooses it by the size of the pictures
    bitrate: options.bitrate,
    batchMs: isVideo ? (options.batchMs ?? DEFAULT_BATCH_MS) : 0,
    idleHeartbeatMs: options.idleHeartbeatMs ?? DEFAULT_IDLE_HEARTBEAT_MS,
    audio: options.audio ?? false,
  };
  if (typeof resolved.audio !== 'boolean') {
    throw new errors.InvalidArgumentError(`'audio' must be a boolean, got '${String(resolved.audio)}'`);
  }
  if (resolved.audio && !isVideo) {
    throw new errors.InvalidArgumentError(`'audio' comes with a stream of kind 'video' only`);
  }
  // As the Android drivers do, a larger number means as fast as possible, so it is lowered to the most
  if (!Number.isInteger(resolved.fps) || resolved.fps < 1) {
    throw new errors.InvalidArgumentError(
      `'fps' must be a positive integer, and more than ${MAX_FPS} is lowered to ${MAX_FPS}, got '${String(resolved.fps)}'`,
    );
  }
  resolved.fps = Math.min(resolved.fps, MAX_FPS);
  assertInteger('quality', resolved.quality, 1, 100);
  assertInteger('scale', resolved.scale, 1, 100);
  if (resolved.bitrate !== undefined) {
    if (!Number.isInteger(resolved.bitrate) || resolved.bitrate < 1) {
      throw new errors.InvalidArgumentError(`'bitrate' must be a positive integer, got '${String(resolved.bitrate)}'`);
    }
    resolved.bitrate = Math.min(Math.max(resolved.bitrate, MIN_BITRATE), MAX_BITRATE);
  }
  assertInteger('batchMs', resolved.batchMs, 0, MAX_BATCH_MS);
  const {idleHeartbeatMs} = resolved;
  if (idleHeartbeatMs !== 0) {
    assertInteger('idleHeartbeatMs', idleHeartbeatMs, MIN_IDLE_HEARTBEAT_MS, MAX_IDLE_HEARTBEAT_MS, '0 or ');
  }
  return resolved;
}

function assertInteger(name: string, value: unknown, min: number, max: number, prefix = ''): void {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new errors.InvalidArgumentError(
      `'${name}' must be ${prefix}an integer between ${min} and ${max}, got '${String(value)}'`,
    );
  }
}
