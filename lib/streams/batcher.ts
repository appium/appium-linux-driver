import type {MediaTrack, MediaUnit} from './types.js';

/**
 * Groups the units of video and of audio into one event per `batchMs`. A batch holds one track, and a video keyframe
 * starts a new one, as Appium may skip a batch up to the next one that starts with a keyframe. A picture of `jpeg` is
 * never held back.
 */
export class UnitBatcher {
  private readonly pending = new Map<MediaTrack, MediaUnit[]>();
  private timer: NodeJS.Timeout | null = null;

  /**
   * @param batchMs - How long a unit waits for more; 0 sends each at once
   * @param onBatch - Sends the units of one track, which are never none
   */
  constructor(
    private readonly batchMs: number,
    private readonly onBatch: (units: MediaUnit[]) => void,
  ) {}

  push(unit: MediaUnit): void {
    if (unit.track === 'video' && unit.key) {
      this.flushTrack(unit.track);
    }
    const batch = this.pending.get(unit.track);
    if (batch) {
      batch.push(unit);
    } else {
      this.pending.set(unit.track, [unit]);
    }
    if (this.batchMs <= 0 || unit.track === 'jpeg') {
      this.flush();
    } else {
      this.timer ??= setTimeout(() => this.flush(), this.batchMs);
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const track of this.pending.keys()) {
      this.flushTrack(track);
    }
  }

  private flushTrack(track: MediaTrack): void {
    const batch = this.pending.get(track);
    if (batch) {
      this.pending.delete(track);
      this.onBatch(batch);
    }
  }
}
