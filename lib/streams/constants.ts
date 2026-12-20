/** The BiDi module of the streams, in the `appium:` namespace that drivers define events in */
export const MEDIA_STREAM_MODULE = 'appium:mediaStream';
export const MEDIA_STARTED_EVENT = `${MEDIA_STREAM_MODULE}.started`;
export const MEDIA_FORMAT_CHANGED_EVENT = `${MEDIA_STREAM_MODULE}.formatChanged`;
export const MEDIA_UNITS_EVENT = `${MEDIA_STREAM_MODULE}.units`;
export const MEDIA_ENDED_EVENT = `${MEDIA_STREAM_MODULE}.ended`;

/** The name of the event that Appium takes the BiDi events of a driver from */
export const BIDI_EVENT_NAME = 'bidiEvent';
/** The name of the event that Appium tells a driver about the events that it skipped for a slow client on */
export const BIDI_BACKPRESSURE_EVENT_NAME = 'bidiBackpressure';

export const DEFAULT_FPS = 5;
export const MAX_FPS = 30;
export const DEFAULT_QUALITY = 80;
export const DEFAULT_SCALE = 100;
export const DEFAULT_IDLE_HEARTBEAT_MS = 1000;
/** A smaller non-zero heartbeat would let a client flood itself with repeated frames */
export const MIN_IDLE_HEARTBEAT_MS = 100;
export const MAX_IDLE_HEARTBEAT_MS = 60_000;
