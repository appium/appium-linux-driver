import {CONGESTED_PROBE_MS} from './constants.js';
import {FeedUnavailableError} from './types.js';
import type {
  FeedInfo,
  MediaControls,
  MediaFeed,
  MediaSink,
  MediaStreamOptions,
  UnitStreamer,
  UnitStreamHandle,
} from './types.js';

/** How often the feed looks whether the clients keep up, and for how long the streamer runs to probe them */
const CONGESTION_CHECK_MS = 100;
const PROBE_WINDOW_MS = 400;

/**
 * The stream of the compositor, through PipeWire, as pictures or video: the units come when the screen changes, at most `fps` in a second,
 * and nothing is taken while the screen stays as it is. An audio track goes on whether the screen changes or not. Every failure to start it is a reason to try another feed. While
 * the clients do not keep up, the streamer is paused, and runs each second until it has made a picture, to see whether
 * they do again.
 */
export class StreamerFeed implements MediaFeed {
  readonly capture = 'pipewire';

  private handle: UnitStreamHandle | null = null;
  private stopped = false;
  /** Whether somebody receives the units, and whether the streamer runs, which is not the same while clients lag */
  private wanted = true;
  private running = true;
  private controls: MediaControls | null = null;
  private watcher: NodeJS.Timeout | null = null;
  /** The second whose probe has made its picture already */
  private probedSecond = -1;

  /**
   * @param streamer - Streams the screen
   * @param area - The part of the screen, in logical pixels
   * @param options - The resolved options of the stream
   */
  constructor(
    private readonly streamer: UnitStreamer,
    private readonly area: {x: number; y: number; width: number; height: number},
    private readonly options: MediaStreamOptions,
  ) {}

  async start(sink: MediaSink, controls: MediaControls): Promise<FeedInfo> {
    let handle: UnitStreamHandle;
    try {
      handle = await this.streamer.open(
        {
          area: this.area,
          video:
            this.options.kind === 'video'
              ? {codec: 'h264', fps: this.options.fps, bitrate: this.options.bitrate, scale: this.options.scale}
              : {codec: 'jpeg', fps: this.options.fps, quality: this.options.quality, scale: this.options.scale},
          ...(this.options.audio ? {audio: {codec: 'aac' as const}} : {}),
        },
        {
          onUnit: (unit) => {
            sink.onUnit(unit);
            if (this.controls?.isCongested()) {
              // One picture is all that a probe needs
              this.probedSecond = Math.floor(performance.now() / CONGESTED_PROBE_MS);
              void this.apply();
            }
          },
          onFormat: (format) => sink.onFormat(format),
          onEnded: (reason) => sink.onEnd(reason),
        },
      );
    } catch (e) {
      throw new FeedUnavailableError((e as Error).message);
    }
    if (this.stopped) {
      // stop() came while the streamer was opening and found nothing to stop
      await handle.stop().catch(() => {});
      throw new Error('The stream was stopped while it was starting');
    }
    this.handle = handle;
    this.controls = controls;
    this.watcher = setInterval(() => void this.apply(), CONGESTION_CHECK_MS);
    const {width, height, audio} = handle.info;
    return {width, height, ...(audio ? {audio} : {})};
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.watcher) {
      clearInterval(this.watcher);
      this.watcher = null;
    }
    const handle = this.handle;
    this.handle = null;
    await handle?.stop().catch(() => {});
  }

  async setActive(active: boolean): Promise<void> {
    this.wanted = active;
    await this.apply();
  }

  async requestKeyFrame(): Promise<void> {
    await this.handle?.requestKeyFrame().catch(() => {});
  }

  /** Runs the streamer if somebody receives it and keeps up, or if it is time to see whether a slow client does */
  private async apply(): Promise<void> {
    const now = performance.now();
    const probing =
      now % CONGESTED_PROBE_MS < PROBE_WINDOW_MS && Math.floor(now / CONGESTED_PROBE_MS) !== this.probedSecond;
    const run = this.wanted && (!this.controls?.isCongested() || probing);
    if (run !== this.running && this.handle) {
      this.running = run;
      await this.handle.setActive?.(run).catch(() => {});
    }
  }
}
