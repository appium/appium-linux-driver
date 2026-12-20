/** What a client gives to start a stream; the missing options get the defaults */
export interface StartMediaStreamOptions {
  /** Frames per second to take at most, 1 or more; more than 60 is lowered to 60 */
  fps?: number;
  /** The JPEG quality, 1 to 100 */
  quality?: number;
  /** The size of the pictures in percent, 1 to 100 */
  scale?: number;
  /** Re-send the last picture after this much time without a change; 0 turns it off, else 100 to 60000 */
  idleHeartbeatMs?: number;
}

/** The options of a stream with the defaults filled in */
export interface MediaStreamOptions {
  fps: number;
  quality: number;
  scale: number;
  idleHeartbeatMs: number;
}

/** Takes one picture of what the stream shows, as JPEG */
export type FrameSource = (options: Pick<MediaStreamOptions, 'quality' | 'scale'>) => Promise<Buffer>;

/** What `linux: startMediaStream` returns, and the `started` event carries */
export interface MediaStreamInfo {
  streamId: string;
  kind: 'jpeg';
  tracks: ['jpeg'];
  codec: 'jpeg';
  /** The BiDi module that the units come in */
  event: string;
  width: number;
  height: number;
}

/** A picture, as it goes into the `units` event */
export interface WireUnit {
  track: 'jpeg';
  /** The number of the unit in the stream, from 0 */
  seq: number;
  /** Microseconds since the stream started */
  ts: number;
  /** Always true: every JPEG stands alone */
  key: true;
  /** The picture as base64 */
  data: string;
}
