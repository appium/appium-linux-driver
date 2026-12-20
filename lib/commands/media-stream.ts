import {errors} from 'appium/driver.js';

import type {LinuxDriver} from '../driver.js';
import {selectDisplays} from '../helper/index.js';
import {PollingFeed, StreamerFeed} from '../streams/index.js';
import type {MediaFeedFactory, MediaStreamInfo} from '../streams/index.js';

declare module '../driver.js' {
  interface LinuxDriver {
    linuxStartMediaStream(
      kind?: string,
      fps?: number,
      quality?: number,
      scale?: number,
      displayId?: string,
      idleHeartbeatMs?: number,
    ): Promise<MediaStreamInfo>;
    linuxStopMediaStream(streamId: string): Promise<void>;
  }
}

/**
 * `linux: startMediaStream`: streams the screen as JPEG pictures in the `appium:mediaStream.*` BiDi events. Subscribe
 * to `appium:mediaStream` before this (the session needs the `webSocketUrl` capability), as the first events come at
 * once. Only one stream runs per session. A picture that is the same as the last one is not sent again before the idle
 * heartbeat, which saves the bandwidth but not the capture.
 *
 * @param kind - The kind of the stream; only `jpeg`, which is the default
 * @param fps - The most pictures per second, 1 or more, lowered to 60 (15 by default)
 * @param quality - The JPEG quality, 1 to 100 (80 by default)
 * @param scale - The size of the pictures in percent of the display, 1 to 100 (100 by default)
 * @param displayId - The display to stream, as `linux: listDisplays` has it; the whole screen if left out
 * @param idleHeartbeatMs - Send the last picture again after this much time without a change: 0 (off), or 100 to 60000
 *   (1000 by default)
 * @returns The id of the stream, and the size of its pictures
 * @throws {errors.InvalidArgumentError} If an option is invalid, the display does not exist, or a stream runs already
 * @throws {errors.UnsupportedOperationError} If the session has no way to take screenshots
 */
export async function linuxStartMediaStream(
  this: LinuxDriver,
  kind: string = 'jpeg',
  fps?: number,
  quality?: number,
  scale?: number,
  displayId?: string,
  idleHeartbeatMs?: number,
): Promise<MediaStreamInfo> {
  if (kind !== 'jpeg') {
    throw new errors.InvalidArgumentError(`'kind' must be 'jpeg', got '${String(kind)}': there is no video stream yet`);
  }
  const [display] = displayId === undefined ? [] : await selectDisplays(this.helper, displayId);
  const target = display ? {area: display.rect} : {};
  // The stream of the compositor needs the area in logical pixels: the display, or all of them
  const area = display?.rect ?? (await findScreenArea(this));
  const feeds: MediaFeedFactory[] = [];
  if (area) {
    feeds.push((options) => new StreamerFeed(this.streamer, area, options));
  }
  feeds.push((options) => new PollingFeed((frame) => this.helper.screenshotJpeg(target, frame), options, this.log));
  return await this.streams.start({fps, quality, scale, idleHeartbeatMs}, feeds);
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

/** @returns The area that all displays cover, in logical pixels; null if the session cannot tell them */
async function findScreenArea(
  driver: LinuxDriver,
): Promise<{x: number; y: number; width: number; height: number} | null> {
  try {
    const displays = await selectDisplays(driver.helper);
    if (displays.length === 0) {
      return null;
    }
    const left = Math.min(...displays.map((d) => d.rect.x));
    const top = Math.min(...displays.map((d) => d.rect.y));
    const right = Math.max(...displays.map((d) => d.rect.x + d.rect.width));
    const bottom = Math.max(...displays.map((d) => d.rect.y + d.rect.height));
    return {x: left, y: top, width: right - left, height: bottom - top};
  } catch {
    return null;
  }
}
