import {randomUUID} from 'node:crypto';

import type {AppiumLogger} from '@appium/types';

import type {
  AudioFormat,
  MediaTrack,
  MediaUnit,
  UnitStreamer,
  UnitStreamHandle,
  UnitStreamHandlers,
  UnitStreamRequest,
} from '../streams/index.js';
import {HelperClient, HelperRequestError, resolveStreamerPath} from './client.js';
import type {HelperNotification} from './protocol.js';

/** The protocol of the streamer that this driver speaks; a streamer with a lower one is not used */
export const STREAMER_PROTOCOL = 1;
/** The protocol that video needs */
export const VIDEO_STREAMER_PROTOCOL = 2;
/** The protocol that an audio track needs */
export const AUDIO_STREAMER_PROTOCOL = 3;
/** What to stream; the stream domain owns the shape, so that the feed and the client cannot drift apart */
export type ScreenStreamRequest = UnitStreamRequest;
/** A piece of a track, with the fields of the units of `appium:mediaStream` */
export type StreamedUnit = MediaUnit;
/** What the caller of `open` gets told while the stream runs */
export type ScreenStreamHandlers = UnitStreamHandlers;
/** What the caller of `open` gets to control the stream with */
export type ScreenStreamHandle = UnitStreamHandle;

/** What the streamer can do with video and audio in this session */
export interface StreamSupport {
  /** The H.264 encoder and the largest picture that it takes; null if there is none */
  h264: {encoder: string; maxWidth: number; maxHeight: number} | null;
  /** Why there is no video; null if there is */
  unavailable: string | null;
  /** Why video cannot have an audio track; null if it can */
  audioUnavailable: string | null;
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
export class ScreenStreamer implements UnitStreamer {
  constructor(private readonly launch: StreamerLauncher) {}

  /** @returns What the streamer says it can do with video and audio; never rejects, as a failure is why there is none */
  async getStreamSupport(): Promise<StreamSupport> {
    const process = this.launch();
    if (!process) {
      return describeNoVideo('The streamer is not installed');
    }
    try {
      const {protocol} = await process.request<{protocol?: number}>('version');
      if (typeof protocol !== 'number' || protocol < VIDEO_STREAMER_PROTOCOL) {
        return describeNoVideo('The streamer is too old for video; update or rebuild it');
      }
      const {video, audio, audioUnavailable, unavailable} = await process.request<{
        video?: {h264?: StreamSupport['h264']; h264Unavailable?: string | null};
        audio?: object | false | null;
        audioUnavailable?: string | null;
        unavailable?: string | null;
      }>('capabilities');
      // The compositor first: without it an encoder is of no use
      if (unavailable) {
        return describeNoVideo(unavailable);
      }
      if (!video?.h264) {
        return describeNoVideo(video?.h264Unavailable ?? 'The streamer has no H.264 encoder');
      }
      let whyNoAudio: string | null = null;
      if (protocol < AUDIO_STREAMER_PROTOCOL) {
        whyNoAudio = 'The streamer is too old for audio; update or rebuild it';
      } else if (!audio) {
        whyNoAudio = audioUnavailable ?? 'The streamer has no AAC encoder';
      }
      return {h264: video.h264, unavailable: null, audioUnavailable: whyNoAudio};
    } catch (e) {
      return describeNoVideo(`The streamer failed: ${(e as Error).message}`);
    } finally {
      await process.stop().catch(() => {});
    }
  }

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
    const state = {ended: false};
    const end = (reason: string) => {
      if (!state.ended) {
        state.ended = true;
        handlers.onEnded(reason);
      }
    };
    const offNotification = process.onNotification(createNotificationHandler(stream, handlers, state, end));
    const offExit = process.onExit((exit) => end(exit.message));
    const close = async () => {
      offNotification();
      offExit();
      await process.stop();
    };
    try {
      const {protocol} = await process.request<{protocol?: number}>('version');
      const needed = getNeededProtocol(request);
      if (typeof protocol !== 'number' || protocol < needed) {
        throw new StreamUnavailableError(
          `The streamer speaks protocol ${protocol}, this needs ${needed}; update or rebuild it`,
        );
      }
      const info = await process.request<ScreenStreamHandle['info']>('start', {
        stream,
        ...request,
      });
      return createHandle(process, stream, info, state, close);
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

/** @returns The support of a streamer or session that makes no video, and so no audio either */
function describeNoVideo(reason: string): StreamSupport {
  return {h264: null, unavailable: reason, audioUnavailable: reason};
}

function getNeededProtocol(request: ScreenStreamRequest): number {
  if (request.audio) {
    return AUDIO_STREAMER_PROTOCOL;
  }
  return request.video.codec === 'h264' ? VIDEO_STREAMER_PROTOCOL : STREAMER_PROTOCOL;
}

/** Passes the notifications of one stream on to its handlers, and ignores the others and those after the end */
function createNotificationHandler(
  stream: string,
  handlers: ScreenStreamHandlers,
  state: {ended: boolean},
  end: (reason: string) => void,
): (notification: HelperNotification) => void {
  return (notification) => {
    if (notification.params?.stream !== stream || state.ended) {
      return;
    }
    const params = notification.params;
    switch (notification.method) {
      case 'unit':
        handlers.onUnit({
          track: params.track as MediaTrack,
          seq: Number(params.seq),
          ts: Number(params.ts),
          key: params.key === true,
          data: Buffer.from(String(params.data), 'base64'),
        });
        break;
      case 'format':
        handlers.onFormat({
          track: params.track as MediaTrack,
          width: Number(params.width),
          height: Number(params.height),
        });
        break;
      case 'ended':
        end(String(params.reason));
        break;
    }
  };
}

/** The handle of a stream that started: it pauses and stops the stream, and ends the streamer process with it */
function createHandle(
  process: StreamerProcess,
  stream: string,
  info: ScreenStreamHandle['info'],
  state: {ended: boolean},
  close: () => Promise<void>,
): ScreenStreamHandle {
  return {
    info: {
      width: info.width,
      height: info.height,
      source: info.source,
      ...(info.audio ? {audio: info.audio satisfies AudioFormat} : {}),
    },
    setActive: async (active) => {
      if (!state.ended) {
        await process.request('pause', {stream, paused: !active}).catch(() => {});
      }
    },
    requestKeyFrame: async () => {
      if (!state.ended) {
        await process.request('keyframe', {stream}).catch(() => {});
      }
    },
    stop: async () => {
      if (!state.ended) {
        state.ended = true;
        await process.request('stop', {stream}).catch(() => {});
      }
      await close();
    },
  };
}
