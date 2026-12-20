/** What a stream carries: pictures that stand alone, or H.264 video */
export type MediaStreamKind = 'jpeg' | 'video';

/** What a client gives to start a stream; the missing options get the defaults */
export interface StartMediaStreamOptions {
  /** `jpeg` if left out */
  kind?: MediaStreamKind;
  /** Frames per second to take at most, 1 or more; more than 60 is lowered to 60 */
  fps?: number;
  /** The JPEG quality, 1 to 100 */
  quality?: number;
  /** The size of the pictures in percent, 1 to 100 */
  scale?: number;
  /** Bits per second of video; moved into 100000 to 50000000 */
  bitrate?: number;
  /** The units of video and audio that come within this time go out in one event, 0 to 1000 */
  batchMs?: number;
  /** Video only: whether to add an audio track of what the default output plays; off if left out */
  audio?: boolean;
  /** Re-send the last picture after this much time without a change; 0 turns it off, else 100 to 60000 */
  idleHeartbeatMs?: number;
}

/** The options of a stream with the defaults filled in */
export interface MediaStreamOptions {
  kind: MediaStreamKind;
  fps: number;
  quality: number;
  scale: number;
  bitrate?: number;
  /** 0 for `jpeg`, whose pictures are never held back */
  batchMs: number;
  audio: boolean;
  idleHeartbeatMs: number;
}

/**
 * A track of a stream, as in the `appium:mediaStream` events of the Android drivers: `jpeg` is a stream of pictures that
 * stand alone, `video` is H.264, and `audio` is AAC in ADTS frames
 */
export type MediaTrack = 'jpeg' | 'video' | 'audio';

/** A piece of a track */
export interface MediaUnit {
  track: MediaTrack;
  /** The number of the unit in its track, from 0; a gap is a unit that a slow client did not get */
  seq: number;
  /** Microseconds since the stream started, on one clock for all tracks */
  ts: number;
  /** Whether the unit can be decoded without the ones before it; always so for a picture of the `jpeg` track */
  key: boolean;
  data: Buffer;
}

/** The size of what a track shows; told with the first picture of a stream, and when it changes */
export interface MediaFormat {
  track: MediaTrack;
  width: number;
  height: number;
}

/** The sound of an audio track, as the Android drivers tell it */
export interface AudioFormat {
  sampleRate: number;
  channels: number;
}

/** What to stream from a streamer of the screen; the tracks are named, so that each has a codec of its own */
export interface UnitStreamRequest {
  /** The part of the screen, in logical pixels */
  area: {x: number; y: number; width: number; height: number};
  video:
    | {codec: 'jpeg'; fps: number; quality?: number; scale?: number}
    | {codec: 'h264'; fps: number; bitrate?: number; scale?: number};
  /** What the default output plays, along with `h264` video */
  audio?: {codec: 'aac'};
}

/** What a streamer calls while a stream runs */
export interface UnitStreamHandlers {
  onUnit(unit: MediaUnit): void;
  onFormat(format: MediaFormat): void;
  /** The stream ended by itself: the compositor closed it, the capture failed, or the streamer exited */
  onEnded(reason: string): void;
}

/** A stream that a streamer makes */
export interface UnitStreamHandle {
  /** The size of the first picture, the compositor that it comes from, and the sound if it was asked for */
  readonly info: {width: number; height: number; source: string; audio?: AudioFormat};
  /** Stops the stream and the streamer; does nothing if it has ended */
  stop(): Promise<void>;
  /** Pauses the stream while nobody receives its units, or lets it go on; the compositor makes no pictures meanwhile */
  setActive(active: boolean): Promise<void>;
  /** Makes the next picture of video a keyframe, or the last one again if the screen does not change */
  requestKeyFrame(): Promise<void>;
}

/** What a streamer of the screen does for the stream feed: the helper domain implements it, so that both agree on the units */
export interface UnitStreamer {
  /** @throws {Error} If the stream cannot start; a `StreamUnavailableError` of the helper if the streamer has no way here */
  open(request: UnitStreamRequest, handlers: UnitStreamHandlers): Promise<UnitStreamHandle>;
}

/** Where a feed puts what it makes */
export interface MediaSink {
  onUnit(unit: MediaUnit): void;
  onFormat(format: MediaFormat): void;
  /** The feed ended by itself, with the reason; it must not call the sink after this */
  onEnd(reason: string): void;
}

/** What a feed may ask of its stream, to spare the work that nobody would receive */
export interface MediaControls {
  /** Whether any client receives the units */
  hasSubscribers(): boolean;
  /** Whether Appium skips the units for a client that reads too slowly */
  isCongested(): boolean;
}

/** What a feed tells of its stream when it starts */
export interface FeedInfo {
  /** The size of the first picture */
  width: number;
  height: number;
  /** The sound of the audio track, if there is one */
  audio?: AudioFormat;
}

/**
 * What makes the units of a stream: screenshots that are taken one after the other, or a stream of the compositor. A
 * feed for video, with or without audio, is one more of these.
 */
export interface MediaFeed {
  /** What the pictures are taken with, as the `started` event tells: `screenshots` or `pipewire` */
  readonly capture: string;
  /**
   * Starts the feed, which delivers its first picture before this returns or after.
   *
   * @returns The size of the first picture, and the sound if there is an audio track
   * @throws {FeedUnavailableError} If the feed cannot work here, which makes the stream try the next one
   */
  start(sink: MediaSink, controls: MediaControls): Promise<FeedInfo>;
  /** Stops the feed and waits until it is done; never rejects */
  stop(): Promise<void>;
  /** Tells the feed that nobody receives its units (or somebody does again), so that it may stop making them */
  setActive?(active: boolean): Promise<void>;
  /** Asks for a keyframe of video; a feed of pictures has no need */
  requestKeyFrame?(): Promise<void>;
}

/** Makes a feed for the options of a stream; the feeds are made when the stream has them resolved */
export type MediaFeedFactory = (options: MediaStreamOptions) => MediaFeed;

/** A feed cannot work in this session, which is no failure of the stream: the next feed is tried */
export class FeedUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedUnavailableError';
  }
}

/** Takes one picture of what the stream shows, as JPEG */
export type FrameSource = (options: Pick<MediaStreamOptions, 'quality' | 'scale'>) => Promise<Buffer>;

/** What `linux: startMediaStream` returns, and the `started` event carries */
export interface MediaStreamInfo {
  streamId: string;
  kind: MediaStreamKind;
  tracks: ['jpeg'] | ['video'] | ['video', 'audio'];
  codec: 'jpeg' | 'h264';
  /** The BiDi module that the units come in */
  event: string;
  /** What the pictures are taken with: `pipewire`, a stream of the compositor, or `screenshots` */
  capture: string;
  width: number;
  height: number;
  /** Only with an audio track */
  audio?: AudioFormat;
}

/** A unit as it goes into the `units` event */
export interface WireUnit {
  track: MediaTrack;
  seq: number;
  ts: number;
  key: boolean;
  /** The data as base64 */
  data: string;
}
