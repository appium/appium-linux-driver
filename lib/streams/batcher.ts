import type {MediaUnit} from './types.js';

/**
 * Groups the units of video into one event per `batchMs`. A batch holds one track, and a video keyframe starts a new one,
 * as Appium may skip a batch up to the next one that starts with a keyframe. A picture of `jpeg` is never held back.
 */
export class UnitBatcher {
  private pending: MediaUnit[] = [];
  private timer: NodeJS.Timeout | null = null;

  /**
   * @param batchMs - How long a unit waits for more; 0 sends each at once
   * @param onBatch - Sends the units, which are never none
   */
  constructor(
    private readonly batchMs: number,
    private readonly onBatch: (units: MediaUnit[]) => void,
  ) {}

  push(unit: MediaUnit): void {
    const [first] = this.pending;
    if (first && (first.track !== unit.track || (unit.track === 'video' && unit.key))) {
      this.flush();
    }
    this.pending.push(unit);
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
    const batch = this.pending;
    if (batch.length > 0) {
      this.pending = [];
      this.onBatch(batch);
    }
  }
}
