import {errors} from 'appium/driver.js';

import type {LinuxDriver} from '../driver.js';
import {getScreenArea, selectDisplays} from '../helper/index.js';
import {PollingFeed, StreamerFeed} from '../streams/index.js';
import type {MediaFeedFactory, MediaStreamInfo, MediaStreamKind} from '../streams/index.js';

/** What `linux: getMediaStreamCapabilities` returns, in the shape of the Android drivers */
export interface MediaStreamCapabilities {
  supported: boolean;
  kinds: MediaStreamKind[];
  /** Whether `video` can have an audio track */
  audio: boolean;
  codecs: {h264: VideoEncoderInfo[]; hevc: VideoEncoderInfo[]};
  /** Why `video` is not among the kinds */
  videoUnavailable?: string;
  /** Why `audio` is false */
  audioUnavailable?: string;
}

/** An H.264 encoder, as `MediaStreamCapabilities` lists it */
export interface VideoEncoderInfo {
  name: string;
  codec: 'h264';
  softwareOnly: boolean;
  maxWidth: number;
  maxHeight: number;
}

declare module '../driver.js' {
  interface LinuxDriver {
    linuxStartMediaStream(
      kind?: string,
      fps?: number,
      quality?: number,
      scale?: number,
      displayId?: string,
      idleHeartbeatMs?: number,
      codec?: string,
      bitrate?: number,
      batchMs?: number,
      audio?: boolean,
    ): Promise<MediaStreamInfo>;
    linuxStopMediaStream(streamId: string): Promise<void>;
    linuxGetMediaStreamCapabilities(): Promise<MediaStreamCapabilities>;
  }
}

/**
 * `linux: startMediaStream`: streams the screen as JPEG pictures or H.264 video in the `appium:mediaStream.*` BiDi
 * events. Subscribe to `appium:mediaStream` before this (the session needs the `webSocketUrl` capability), as the first
 * events come at once. Only one stream runs per session. A screen that does not change costs no bandwidth.
 *
 * @param kind - `jpeg`, which is the default, or `video`
 * @param fps - The most pictures per second, 1 or more, lowered to 60 (15 by default, 30 for video)
 * @param quality - `jpeg` only: the quality, 1 to 100 (80 by default)
 * @param scale - The size of the pictures in percent of the display, 1 to 100 (100 by default)
 * @param displayId - The display to stream, as `linux: listDisplays` has it; the whole screen if left out
 * @param idleHeartbeatMs - `jpeg` only: send the last picture again after this much time without a change: 0 (off), or
 *   100 to 60000 (1000 by default)
 * @param codec - `video` only: `h264`, which is the default and the only one
 * @param bitrate - `video` only: bits per second, moved into 100000 to 50000000 (by the size of the pictures by default)
 * @param batchMs - `video` only: send the units that come within this time in one event, 0 to 1000 (40 by default)
 * @param audio - `video` only: add an AAC track of what the default audio output plays (off by default)
 * @returns The id of the stream, and the size of its pictures
 * @throws {errors.InvalidArgumentError} If an option is invalid, the display does not exist, or a stream runs already
 * @throws {errors.UnsupportedOperationError} If the session has no way to make such a stream
 */
export async function linuxStartMediaStream(
  this: LinuxDriver,
  kind: string = 'jpeg',
  fps?: number,
  quality?: number,
  scale?: number,
  displayId?: string,
  idleHeartbeatMs?: number,
  codec?: string,
  bitrate?: number,
  batchMs?: number,
  audio?: boolean,
): Promise<MediaStreamInfo> {
  if (kind !== 'jpeg' && kind !== 'video') {
    throw new errors.InvalidArgumentError(`'kind' must be 'jpeg' or 'video', got '${String(kind)}'`);
  }
  if (kind === 'video' && codec !== undefined && codec !== 'h264') {
    throw new errors.InvalidArgumentError(`'codec' must be 'h264', got '${String(codec)}': there is no other encoder`);
  }
  const [display] = displayId === undefined ? [] : await selectDisplays(this.helper, displayId);
  const target = display ? {area: display.rect} : {};
  // The stream of the compositor needs the area in logical pixels: the display, or all of them
  const area = display?.rect ?? (await getScreenArea(this.helper));
  const feeds: MediaFeedFactory[] = [];
  if (area) {
    feeds.push((options) => new StreamerFeed(this.streamer, area, options));
  }
  // Screenshots make pictures only
  if (kind === 'jpeg') {
    feeds.push((options) => new PollingFeed((frame) => this.helper.screenshotJpeg(target, frame), options, this.log));
  }
  return await this.streams.start({kind, fps, quality, scale, bitrate, batchMs, idleHeartbeatMs, audio}, feeds);
}

/**
 * `linux: stopMediaStream`: stops a stream. The `ended` event follows. A picture that is being taken is given up on, so the
 * helper may still be at it, and a screenshot right after may wait for it.
 * Stopping one that has ended does nothing.
 *
 * @param streamId - The id that `linux: startMediaStream` returned
 * @throws {errors.InvalidArgumentError} If the id is not one of this session
 */
export async function linuxStopMediaStream(this: LinuxDriver, streamId: string): Promise<void> {
  await this.streams.stop(streamId);
}

/**
 * `linux: getMediaStreamCapabilities`: tells what can be streamed. `jpeg` is always listed, as it falls back to
 * screenshots; `video` needs the streamer, a compositor that it can stream, and OpenH264, and its audio track FDK AAC.
 */
export async function linuxGetMediaStreamCapabilities(this: LinuxDriver): Promise<MediaStreamCapabilities> {
  const {h264, unavailable, audioUnavailable} = await this.streamer.getStreamSupport();
  const encoders: VideoEncoderInfo[] = h264
    ? [
        {
          name: h264.encoder,
          codec: 'h264',
          softwareOnly: true,
          maxWidth: h264.maxWidth,
          maxHeight: h264.maxHeight,
        },
      ]
    : [];
  return {
    supported: true,
    kinds: h264 ? ['jpeg', 'video'] : ['jpeg'],
    audio: audioUnavailable === null,
    codecs: {h264: encoders, hevc: []},
    ...(unavailable ? {videoUnavailable: unavailable} : {}),
    ...(audioUnavailable ? {audioUnavailable} : {}),
  };
}
