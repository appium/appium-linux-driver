import {FeedUnavailableError} from './types.js';
import type {MediaControls, MediaFeed, MediaSink, MediaStreamOptions, MediaFormat, MediaUnit} from './types.js';

/** What the feed asks of a streamer: the same as `ScreenStreamer` of the helper domain, which is not imported here */
export interface UnitStreamer {
  open(
    request: {
      area: {x: number; y: number; width: number; height: number};
      video: {codec: 'jpeg'; fps: number; quality?: number; scale?: number};
    },
    handlers: {
      onUnit(unit: MediaUnit): void;
      onFormat(format: MediaFormat): void;
      onEnded(reason: string): void;
    },
  ): Promise<{
    info: {width: number; height: number; source: string};
    stop(): Promise<void>;
    setActive?(active: boolean): Promise<void>;
  }>;
}

/**
 * The stream of the compositor, through PipeWire: the units come when the screen changes, at most `fps` in a second,
 * and nothing is taken while the screen stays as it is. Every failure to start it is a reason to try another feed.
 */
export class StreamerFeed implements MediaFeed {
  readonly capture = 'pipewire';

  private handle: Awaited<ReturnType<UnitStreamer['open']>> | null = null;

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

  async start(sink: MediaSink, _controls: MediaControls): Promise<{width: number; height: number}> {
    try {
      this.handle = await this.streamer.open(
        {
          area: this.area,
          video: {codec: 'jpeg', fps: this.options.fps, quality: this.options.quality, scale: this.options.scale},
        },
        {
          onUnit: (unit) => sink.onUnit(unit),
          onFormat: (format) => sink.onFormat(format),
          onEnded: (reason) => sink.onEnd(reason),
        },
      );
    } catch (e) {
      throw new FeedUnavailableError((e as Error).message);
    }
    const {width, height} = this.handle.info;
    return {width, height};
  }

  async stop(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    await handle?.stop().catch(() => {});
  }

  async setActive(active: boolean): Promise<void> {
    await this.handle?.setActive?.(active).catch(() => {});
  }
}
