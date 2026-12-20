/** The BiDi module of the streams, in the `appium:` namespace that drivers define events in */
export const MEDIA_STREAM_MODULE = 'appium:mediaStream';
/** Sent once the first picture is taken, with what the client needs to read the units */
export const MEDIA_STARTED_EVENT = `${MEDIA_STREAM_MODULE}.started`;
/** Sent when the size of the pictures changes, and with the first picture */
export const MEDIA_FORMAT_CHANGED_EVENT = `${MEDIA_STREAM_MODULE}.formatChanged`;
/** Carries the pictures */
export const MEDIA_UNITS_EVENT = `${MEDIA_STREAM_MODULE}.units`;
/** Sent when the stream ends, with the reason */
export const MEDIA_ENDED_EVENT = `${MEDIA_STREAM_MODULE}.ended`;

/** The name of the event that Appium takes the BiDi events of a driver from */
export const BIDI_EVENT_NAME = 'bidiEvent';
/** The name of the event that Appium tells a driver about the events that it skipped for a slow client on */
export const BIDI_BACKPRESSURE_EVENT_NAME = 'bidiBackpressure';

/** Pictures per second when the client gives none */
export const DEFAULT_FPS = 15;
/** The most pictures per second; the Android drivers allow as many */
export const MAX_FPS = 60;
/** Pictures per second of video when the client gives none */
export const DEFAULT_VIDEO_FPS = 30;
/** Bits per second of video when the client gives none */
export const DEFAULT_BITRATE = 4_000_000;
/** A bitrate out of this range is moved into it, as the Android drivers do */
export const MIN_BITRATE = 100_000;
export const MAX_BITRATE = 50_000_000;
/** In milliseconds: the units of video that come within this time go out in one event */
export const DEFAULT_BATCH_MS = 40;
/** In milliseconds: the longest batch */
export const MAX_BATCH_MS = 1000;
/** In milliseconds: the least time between two requests for a keyframe */
export const KEYFRAME_REQUEST_MIN_INTERVAL_MS = 1000;
/** The JPEG quality, in percent, when the client gives none */
export const DEFAULT_QUALITY = 80;
/** The size of the pictures, in percent of the screen, when the client gives none */
export const DEFAULT_SCALE = 100;
/** In milliseconds: the last picture goes out again after this much time without a change */
export const DEFAULT_IDLE_HEARTBEAT_MS = 1000;
/** In milliseconds. A smaller non-zero heartbeat would let a client flood itself with repeated frames */
export const MIN_IDLE_HEARTBEAT_MS = 100;
/** In milliseconds: the longest idle heartbeat */
export const MAX_IDLE_HEARTBEAT_MS = 60_000;

/** While Appium skips the units, a cycle of work takes this many times longer: nobody receives the pictures in between */
export const CONGESTED_SLOWDOWN = 4;
/** In milliseconds: while Appium skips the units, an unchanged picture goes out this often, to find out when it stops */
export const CONGESTED_PROBE_MS = 1000;
/** In milliseconds: how often a stream looks at who receives it, and whether the last picture is to go out again */
export const TICK_MS = 100;
