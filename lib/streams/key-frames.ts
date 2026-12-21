import {KEYFRAME_REQUEST_MIN_INTERVAL_MS} from './constants.js';

/** Asks for keyframes of video, at most one per interval: a request that comes sooner is made when the interval ends */
export class KeyFrameRequester {
  private lastAt = -Infinity;
  private retry: NodeJS.Timeout | null = null;

  /** @param send - Makes the request; must not throw */
  constructor(private readonly send: () => void) {}

  request(): void {
    const elapsed = performance.now() - this.lastAt;
    if (elapsed < KEYFRAME_REQUEST_MIN_INTERVAL_MS) {
      this.retry ??= setTimeout(() => {
        this.retry = null;
        this.request();
      }, KEYFRAME_REQUEST_MIN_INTERVAL_MS - elapsed);
      return;
    }
    this.cancel();
    this.lastAt = performance.now();
    this.send();
  }

  /** Drops the request that waits, as a keyframe has come meanwhile */
  cancel(): void {
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
    }
  }
}
