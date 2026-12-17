import type {HelperManager} from '../helper/index.js';
import type {PointerAction} from './actions-validate.js';

/** A position on the screen, in logical pixels */
interface Point {
  x: number;
  y: number;
}

/** What a pointer run needs from the session */
export interface PointerHost {
  helper: Pick<HelperManager, 'movePointer' | 'pressButton'>;
  /** Where actions left the pointer, kept across runs; null until one moves it */
  pointerAt: Point | null;
  /** @returns The screen position of the corner of the content area of the current window */
  getWindowOrigin(): Promise<Point>;
  /** @returns The center of the element, relative to that corner */
  getElementCenter(elementId: string): Promise<Point>;
}

/** The time between the positions of a pointer move that takes time, which a person's mouse reports about as often */
const GLIDE_STEP_MS = 16;

/** Runs the actions of a pointer source on the screen of the compositor */
export class PointerRun {
  /** The buttons that this run pressed and has not released, in the order of pressing */
  readonly pressed: number[] = [];
  /** The window origin is read once per run: a run that moves the window itself is not supported */
  private origin: Promise<Point> | null = null;
  /** Set when the run failed, so that a move that takes time stops where it is */
  private stopped = false;

  constructor(private readonly host: PointerHost) {}

  /**
   * Runs one action. A move that takes time is not awaited here, so that other sources go on meanwhile.
   *
   * @returns For an action that takes time, a promise of its end: the error that stopped it, else null. It never
   *   rejects, so a failure of another source in the same tick cannot leave it unhandled. (Wrapped: an async function
   *   would otherwise wait for it.)
   */
  async perform(action: PointerAction): Promise<{finished: Promise<Error | null>} | null> {
    switch (action.type) {
      case 'pointerDown':
      case 'pointerUp':
        await this.press(action.button, action.type === 'pointerDown');
        return null;
      case 'pointerMove': {
        const target = await this.resolveTarget(action);
        if (action.duration === 0) {
          await this.moveTo(target.x, target.y);
          return null;
        }
        return {finished: this.glide(target.x, target.y, action.duration)};
      }
      default:
        return null; // a mouse has nothing to cancel
    }
  }

  /** Releases the buttons that this run left pressed, the last pressed first */
  async releasePressed(): Promise<void> {
    this.stopped = true;
    for (const button of this.pressed.splice(0).reverse()) {
      await this.host.helper.pressButton(button, false).catch(() => {});
    }
  }

  private async press(button: number, down: boolean): Promise<void> {
    const changed = await this.host.helper.pressButton(button, down);
    if (down && changed) {
      this.pressed.push(button);
    } else if (!down) {
      const index = this.pressed.lastIndexOf(button);
      if (index >= 0) {
        this.pressed.splice(index, 1);
      }
    }
  }

  private async moveTo(x: number, y: number): Promise<void> {
    await this.host.helper.movePointer(x, y);
    this.host.pointerAt = {x, y};
  }

  private async glide(x: number, y: number, durationMs: number): Promise<Error | null> {
    try {
      await this.glideTo(x, y, durationMs);
      return null;
    } catch (e) {
      return e as Error;
    }
  }

  private async glideTo(x: number, y: number, durationMs: number): Promise<void> {
    const from = this.host.pointerAt;
    const steps = from ? Math.max(1, Math.round(durationMs / GLIDE_STEP_MS)) : 1;
    for (let step = 1; step <= steps; step++) {
      await new Promise((resolve) => setTimeout(resolve, durationMs / steps));
      if (this.stopped) {
        return;
      }
      const done = step / steps;
      await this.moveTo(from ? from.x + (x - from.x) * done : x, from ? from.y + (y - from.y) * done : y);
    }
  }

  /** @returns The position on the screen that the move goes to */
  private async resolveTarget(move: Extract<PointerAction, {type: 'pointerMove'}>): Promise<Point> {
    const {origin} = move;
    if (origin === 'pointer') {
      const from = this.host.pointerAt ?? (await this.getWindowOrigin());
      return {x: from.x + move.x, y: from.y + move.y};
    }
    const window = await this.getWindowOrigin();
    if (origin === 'viewport') {
      return {x: window.x + move.x, y: window.y + move.y};
    }
    // The center of the element, in the window that AT-SPI measures its position from
    const center = await this.host.getElementCenter(origin.element);
    return {x: Math.round(window.x + center.x + move.x), y: Math.round(window.y + center.y + move.y)};
  }

  private async getWindowOrigin(): Promise<Point> {
    this.origin ??= this.host.getWindowOrigin();
    return await this.origin;
  }
}
