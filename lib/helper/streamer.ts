import {randomUUID} from 'node:crypto';

import type {AppiumLogger} from '@appium/types';

import {HelperClient, HelperRequestError, resolveStreamerPath} from './client.js';
import type {HelperNotification} from './protocol.js';

/** The protocol of the streamer that this driver speaks; a streamer with a lower one is not used */
export const STREAMER_PROTOCOL = 1;
/** A track of a stream. `jpeg` is what the streamer makes now; `video` and `audio` are for the encoders that are to come */
export type StreamTrack = 'jpeg' | 'video' | 'audio';

/** What to stream. The tracks are named, so that a video track with a codec and an audio track can be asked for as well */
export interface ScreenStreamRequest {
  /** The part of the screen, in logical pixels */
  area: {x: number; y: number; width: number; height: number};
  video: {codec: 'jpeg'; fps: number; quality?: number; scale?: number};
}

/** A piece of a track, with the fields of the units of `appium:mediaStream` */
export interface StreamedUnit {
  track: StreamTrack;
  seq: number;
  /** Microseconds since the stream started, on one clock for all tracks */
  ts: number;
  /** Whether the unit can be decoded without the ones before it */
  key: boolean;
  data: Buffer;
}

/** The size of what a track shows; told with the first picture, and again when it changes */
export interface StreamedFormat {
  track: StreamTrack;
  width: number;
  height: number;
}

export interface ScreenStreamHandlers {
  onUnit(unit: StreamedUnit): void;
  onFormat(format: StreamedFormat): void;
  /** The stream ended by itself: the compositor closed it, the capture failed, or the streamer exited */
  onEnded(reason: string): void;
}

export interface ScreenStreamHandle {
  /** The size of the first picture, and the compositor that it comes from */
  readonly info: {width: number; height: number; source: string};
  /** Stops the stream and the streamer; does nothing if it has ended */
  stop(): Promise<void>;
  /** Pauses the stream while nobody receives its units, or lets it go on; the compositor makes no pictures meanwhile */
  setActive(active: boolean): Promise<void>;
}

/** The streamer cannot stream here: it is not installed, or the session or the compositor has no way */
export class StreamUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamUnavailableError';
  }
}

/** What a streamer process does for the driver; a `HelperClient` does it, and a test may stand in */
export interface StreamerProcess {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  onNotification(listener: (notification: HelperNotification) => void): () => void;
  onExit(listener: (error: Error) => void): () => void;
  stop(): Promise<void>;
}

/** Starts a streamer process; null if it is not installed */
export type StreamerLauncher = () => StreamerProcess | null;

/** Starts the bundled streamer (see `resolveStreamerPath`) */
export function createStreamerLauncher(log: () => AppiumLogger): StreamerLauncher {
  return () => {
    const path = resolveStreamerPath();
    if (!path) {
      return null;
    }
    log().info(`Starting the streamer '${path}'`);
    return HelperClient.start(path, log(), [], 'streamer');
  };
}

/** Streams the screen through the streamer: one process per stream, which ends with it */
export class ScreenStreamer {
  constructor(private readonly launch: StreamerLauncher) {}

  /**
   * Starts a stream and waits for its first picture.
   *
   * @param request - What to stream
   * @param handlers - Receive the units and the end of the stream; set before the streamer starts, so none is missed
   * @returns The stream
   * @throws {StreamUnavailableError} If the streamer is not installed, too old, or has no way to stream in this session
   */
  async open(request: ScreenStreamRequest, handlers: ScreenStreamHandlers): Promise<ScreenStreamHandle> {
    const process = this.launch();
    if (!process) {
      throw new StreamUnavailableError('The streamer is not installed');
    }
    const stream = randomUUID();
    let ended = false;
    const end = (reason: string) => {
      if (!ended) {
        ended = true;
        handlers.onEnded(reason);
      }
    };
    const offNotification = process.onNotification((notification) => {
      if (notification.params?.stream !== stream || ended) {
        return;
      }
      const params = notification.params;
      switch (notification.method) {
        case 'unit':
          handlers.onUnit({
            track: params.track as StreamTrack,
            seq: Number(params.seq),
            ts: Number(params.ts),
            key: params.key === true,
            data: Buffer.from(String(params.data), 'base64'),
          });
          break;
        case 'format':
          handlers.onFormat({
            track: params.track as StreamTrack,
            width: Number(params.width),
            height: Number(params.height),
          });
          break;
        case 'ended':
          end(String(params.reason));
          break;
      }
    });
    const offExit = process.onExit((exit) => end(exit.message));
    const close = async () => {
      offNotification();
      offExit();
      await process.stop();
    };
    try {
      const {protocol} = await process.request<{protocol?: number}>('version');
      if (typeof protocol !== 'number' || protocol < STREAMER_PROTOCOL) {
        throw new StreamUnavailableError(`The streamer speaks protocol ${protocol}, this needs ${STREAMER_PROTOCOL}`);
      }
      const info = await process.request<{width: number; height: number; source: string}>('start', {
        stream,
        ...request,
      });
      return {
        info: {width: info.width, height: info.height, source: info.source},
        setActive: async (active) => {
          if (!ended) {
            await process.request('pause', {stream, paused: !active}).catch(() => {});
          }
        },
        stop: async () => {
          if (!ended) {
            ended = true;
            await process.request('stop', {stream}).catch(() => {});
          }
          await close();
        },
      };
    } catch (e) {
      await close().catch(() => {});
      throw e instanceof StreamUnavailableError
        ? e
        : new StreamUnavailableError(
            e instanceof HelperRequestError ? e.message : `The streamer failed to start: ${(e as Error).message}`,
          );
    }
  }
}
