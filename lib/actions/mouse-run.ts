import {setTimeout as delay} from 'node:timers/promises';

import type {HelperManager} from '../helper/index.js';
import {MAX_SCROLL_REQUEST_PX, MIN_SCROLL_STEP_PX} from './limits.js';
import type {PointerAction, PointerMoveAction, WheelAction} from './types.js';

/** A position on the screen, in logical pixels */
interface Point {
  x: number;
  y: number;
}

/** What a mouse run needs from the session */
export interface MouseHost {
  helper: Pick<HelperManager, 'movePointer' | 'pressButton' | 'scroll'>;
  /** Where actions left the pointer, kept across runs; null until one moves it */
  pointerAt: Point | null;
  /** @returns The screen position of the corner of the content area of the current window */
  getWindowOrigin(): Promise<Point>;
  /** @returns The screen position of the corner of the content area of the window that contains the element */
  getElementWindowOrigin(elementId: string): Promise<Point>;
  /** @returns The center of the element, measured from the corner of its window */
  getElementCenterInWindow(elementId: string): Promise<Point>;
}

/** The time between the steps of a move or a scroll that takes time, which a person's mouse reports about as often */
const GLIDE_STEP_MS = 16;

/** Runs the actions of the pointer and the wheel source, which are one mouse, on the screen of the compositor */
export class MouseRun {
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
    private readonly host: MouseHost,
    private readonly signal: AbortSignal,
  ) {}

  /**
   * Runs one action. A move or scroll that takes time is not awaited here, so that other sources go on meanwhile.
   *
   * @returns For an action that takes time, a promise of its end: the error that stopped it, else null. It never
   *   rejects, so a failure of another source in the same tick cannot leave it unhandled. (Wrapped: an async function
   *   would otherwise wait for it.)
   */
  async perform(action: PointerAction | WheelAction): Promise<{finished: Promise<Error | null>} | null> {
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
        return {finished: this.finish(async () => await this.glideTo(target, action.duration))};
      }
      case 'scroll': {
        // The wheel turns where the pointer is, so the pointer goes there first
        await this.moveTo(await this.resolveTarget(action));
        if (action.duration === 0) {
          await this.scrollBy(action.deltaX, action.deltaY);
          return null;
        }
        return {finished: this.finish(async () => await this.scrollOver(action))};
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

  /** @returns What stopped the run, or null if it ended */
  private async finish(run: () => Promise<void>): Promise<Error | null> {
    try {
      await run();
      return null;
    } catch (e) {
      return e as Error;
    }
  }

  /** Moves in whole pixels, ending exactly on the target, and leaves out a step that stays where the pointer is */
  private async glideTo(target: Point, durationMs: number): Promise<void> {
    const from = this.host.pointerAt ?? (await this.getWindowOrigin());
    await this.runOverTime(durationMs, async (done) => {
      const next =
        done >= 1
          ? target
          : {x: Math.round(from.x + (target.x - from.x) * done), y: Math.round(from.y + (target.y - from.y) * done)};
      const at = this.host.pointerAt;
      if (!at || at.x !== next.x || at.y !== next.y) {
        await this.moveTo(next);
      }
    });
  }

  /** Scrolls in steps, and carries what is too little for the compositor on an axis to the next step; the last step sends it all */
  private async scrollOver({deltaX, deltaY, duration}: WheelAction): Promise<void> {
    let sentX = 0;
    let sentY = 0;
    await this.runOverTime(duration, async (done) => {
      const [x, y] = [deltaX * done, deltaY * done];
      const sendX = done >= 1 || Math.abs(x - sentX) >= MIN_SCROLL_STEP_PX;
      const sendY = done >= 1 || Math.abs(y - sentY) >= MIN_SCROLL_STEP_PX;
      if (!sendX && !sendY) {
        return;
      }
      const [stepX, stepY] = [sendX ? x - sentX : 0, sendY ? y - sentY : 0];
      if (sendX) {
        sentX = x;
      }
      if (sendY) {
        sentY = y;
      }
      await this.scrollBy(stepX, stepY);
    });
  }

  /** Scrolls in requests that the helper takes: none is longer than `MAX_SCROLL_REQUEST_PX` on an axis */
  private async scrollBy(deltaX: number, deltaY: number): Promise<void> {
    const requests = Math.ceil(Math.max(Math.abs(deltaX), Math.abs(deltaY)) / MAX_SCROLL_REQUEST_PX);
    for (let request = 0; request < requests; request++) {
      await this.host.helper.scroll(deltaX / requests, deltaY / requests);
    }
  }

  /**
   * Calls the step with the part of the way that is done, in steps at about `GLIDE_STEP_MS`. A slow request skips the
   * steps it made late, it does not stretch the time; the last step is at 1. A failed run stops where it is.
   */
  private async runOverTime(durationMs: number, step: (done: number) => Promise<void>): Promise<void> {
    const start = performance.now();
    let due = Math.min(GLIDE_STEP_MS, durationMs);
    for (;;) {
      try {
        await delay(Math.max(0, start + due - performance.now()), undefined, {signal: this.signal});
      } catch {
        return; // the run failed: stop where the pointer is
      }
      // The last step is exact, whatever the clock says
      const done = due >= durationMs ? 1 : Math.min(1, (performance.now() - start) / durationMs);
      await step(done);
      if (done >= 1) {
        return;
      }
      // A timer may fire just before `due`, which must not pick the same slot again
      const elapsed = Math.max(due, performance.now() - start);
      due = Math.min(durationMs, (Math.floor(elapsed / GLIDE_STEP_MS) + 1) * GLIDE_STEP_MS);
    }
  }

  /** @returns The position on the screen that the move goes to */
  private async resolveTarget(move: Pick<PointerMoveAction, 'x' | 'y' | 'origin'>): Promise<Point> {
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
