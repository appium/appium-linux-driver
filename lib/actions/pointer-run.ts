import {setTimeout as delay} from 'node:timers/promises';

import type {HelperManager} from '../helper/index.js';
import type {PointerAction, PointerMoveAction} from './types.js';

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
  /** @returns The screen position of the corner of the content area of the window that contains the element */
  getElementWindowOrigin(elementId: string): Promise<Point>;
  /** @returns The center of the element, measured from the corner of its window */
  getElementCenterInWindow(elementId: string): Promise<Point>;
}

/** The time between the positions of a pointer move that takes time, which a person's mouse reports about as often */
const GLIDE_STEP_MS = 16;

/** Runs the actions of a pointer source on the screen of the compositor */
export class PointerRun {
  /** The buttons that this run pressed and has not released, in the order of pressing */
  readonly pressed: number[] = [];
  /** The window origin is read once per run: a run that moves the window itself is not supported */
  private origin: Promise<Point> | null = null;
  /** The same for the window of each element, so that a drag does not look the window up at every move */
  private readonly elementOrigins = new Map<string, Promise<Point>>();

  /**
   * @param host - The session that the pointer moves in
   * @param signal - Aborted when the run failed: a move that takes time then stops where it is
   */
  constructor(
    private readonly host: PointerHost,
    private readonly signal: AbortSignal,
  ) {}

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
          await this.moveTo(target);
          return null;
        }
        return {finished: this.glide(target, action.duration)};
      }
      default:
        return null; // a mouse has nothing to cancel
    }
  }

  /** Releases the buttons that this run left pressed, the last pressed first */
  async releasePressed(): Promise<void> {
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

  private async moveTo({x, y}: Point): Promise<void> {
    await this.host.helper.movePointer(x, y);
    this.host.pointerAt = {x, y};
  }

  private async glide(target: Point, durationMs: number): Promise<Error | null> {
    try {
      await this.glideTo(target, durationMs);
      return null;
    } catch (e) {
      return e as Error;
    }
  }

  /** Moves in steps at about `GLIDE_STEP_MS`; a slow request skips the steps it made late, it does not stretch the move */
  private async glideTo(target: Point, durationMs: number): Promise<void> {
    const from = this.host.pointerAt ?? (await this.getWindowOrigin());
    const start = Date.now();
    let due = Math.min(GLIDE_STEP_MS, durationMs);
    for (;;) {
      try {
        await delay(Math.max(0, start + due - Date.now()), undefined, {signal: this.signal});
      } catch {
        return; // the run failed: stop where the pointer is
      }
      // The last step is exact, whatever the clock says
      const done = due >= durationMs ? 1 : Math.min(1, (Date.now() - start) / durationMs);
      await this.moveTo({x: from.x + (target.x - from.x) * done, y: from.y + (target.y - from.y) * done});
      if (done >= 1) {
        return;
      }
      due = Math.min(durationMs, (Math.floor((Date.now() - start) / GLIDE_STEP_MS) + 1) * GLIDE_STEP_MS);
    }
  }

  /** @returns The position on the screen that the move goes to */
  private async resolveTarget(move: PointerMoveAction): Promise<Point> {
    const {origin} = move;
    if (typeof origin === 'object') {
      const [window, center] = await Promise.all([
        this.getElementWindowOrigin(origin.element),
        this.host.getElementCenterInWindow(origin.element),
      ]);
      return {x: window.x + center.x + move.x, y: window.y + center.y + move.y};
    }
    const from =
      origin === 'pointer' ? (this.host.pointerAt ?? (await this.getWindowOrigin())) : await this.getWindowOrigin();
    return {x: from.x + move.x, y: from.y + move.y};
  }

  private async getElementWindowOrigin(elementId: string): Promise<Point> {
    let origin = this.elementOrigins.get(elementId);
    if (!origin) {
      origin = this.host.getElementWindowOrigin(elementId);
      this.elementOrigins.set(elementId, origin);
    }
    return await origin;
  }

  private async getWindowOrigin(): Promise<Point> {
    this.origin ??= this.host.getWindowOrigin();
    return await this.origin;
  }
}
