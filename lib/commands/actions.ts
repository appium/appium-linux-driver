import {setTimeout as delay} from 'node:timers/promises';

import type {ActionSequence} from '@appium/types';
import {util} from 'appium/support.js';

import {MouseRun, getDuration, validateSequences} from '../actions/index.js';
import type {InputAction, MouseHost, PointerAction, Sequence, WheelAction} from '../actions/index.js';
import type {LinuxDriver} from '../driver.js';

declare module '../driver.js' {
  interface LinuxDriver {
    performActions(actions: ActionSequence[]): Promise<void>;
    linuxScroll(
      elementId?: string,
      x?: number,
      y?: number,
      deltaX?: number,
      deltaY?: number,
      duration?: number,
    ): Promise<void>;
    releaseActions(): Promise<void>;
  }
}

/**
 * Runs W3C action sequences: key, mouse pointer, wheel and pause. The input goes through the native helper.
 * The sequences are checked before anything runs, and when a run fails the keys and buttons that it pressed are
 * released. The pointer and the wheel need to know where the window is on the screen, which KDE (KWin) and GNOME with the
 * extension of the driver tell.
 *
 * @param actions - The action sequences; the actions of one tick of all sequences run together
 * @throws {errors.NoSuchWindowError} If the pointer or the wheel needs a window that is closed or hidden
 * @throws {errors.UnsupportedOperationError} If a sequence uses a pen or touch, or the session offers
 *   no input injection or, for the pointer and the wheel, no window positions
 * @throws {errors.InvalidArgumentError} If an action is malformed or presses a key that the compositor cannot type
 * @throws {errors.MoveTargetOutOfBoundsError} If a pointer move ends outside the screen
 */
export async function performActions(this: LinuxDriver, actions: ActionSequence[]): Promise<void> {
  const sequences = validateSequences(actions);
  const ticks = Math.max(0, ...sequences.map((s) => s.actions.length));
  // The keys that this run pressed and has not released, in the order of pressing
  const pressed: string[] = [];
  const abort = new AbortController();
  const mouse = new MouseRun(buildMouseHost(this), abort.signal);
  // What the current tick still waits for; none of it rejects
  let running: Promise<Error | null>[] = [];
  try {
    for (let tick = 0; tick < ticks; tick++) {
      running = [];
      for (const sequence of sequences) {
        const action = sequence.actions[tick];
        if (action && action.type !== 'pause') {
          const timed = await perform(this, sequence, action as InputAction, pressed, mouse);
          if (timed) {
            running.push(timed.finished);
          }
        }
      }
      const pauseMs = Math.max(
        0,
        ...sequences.map((s) => (s.actions[tick]?.type === 'pause' ? getDuration(s.actions[tick]) : 0)),
      );
      if (pauseMs > 0) {
        running.push(wait(pauseMs, abort.signal));
      }
      // The first failure ends the tick, without waiting for the pauses and moves of the other sources
      await Promise.all(
        running.map(async (outcome) => {
          const failure = await outcome;
          if (failure) {
            throw failure;
          }
        }),
      );
    }
  } catch (e) {
    abort.abort();
    // A step that is on its way must end before the input is released, or it would move the pointer afterwards
    await Promise.all(running);
    // A failed run must not leave Ctrl or Shift pressed in the compositor; keys of earlier runs stay as they are
    for (const value of pressed.reverse()) {
      await this.helper.pressKey(value, false).catch(() => {});
    }
    await mouse.releasePressed();
    throw e;
  }
}

/**
 * Scrolls the window at a position, like a wheel source with a single scroll action.
 *
 * @param elementId - An element that the position counts from; the window if there is none
 * @param x - The horizontal offset from the origin, in pixels
 * @param y - The vertical offset from the origin
 * @param deltaX - Pixels to scroll to the right, negative to the left
 * @param deltaY - Pixels to scroll down, negative up
 * @param duration - How long the scroll takes, in milliseconds
 * @throws {errors.NoSuchWindowError} If the window to scroll is closed or hidden
 */
export async function linuxScroll(
  this: LinuxDriver,
  elementId?: string,
  x = 0,
  y = 0,
  deltaX = 0,
  deltaY = 0,
  duration = 0,
): Promise<void> {
  const origin = elementId ? util.wrapElement(elementId) : 'viewport';
  await this.performActions([
    {type: 'wheel', id: 'wheel', actions: [{type: 'scroll', x, y, deltaX, deltaY, duration, origin}]},
  ] as ActionSequence[]);
}

/**
 * Releases the keys and mouse buttons that action sequences hold and forgets where they left the pointer; does
 * nothing if no input was used.
 */
export async function releaseActions(this: LinuxDriver): Promise<void> {
  this.pointerAt = null;
  await this.helper.releaseHeldInput();
}

/** @returns A promise for the end of the action if it takes time, such as a pointer move over a duration; see `MouseRun.perform` */
async function perform(
  driver: LinuxDriver,
  sequence: Sequence,
  action: InputAction,
  pressed: string[],
  mouse: MouseRun,
): Promise<{finished: Promise<Error | null>} | null> {
  if (sequence.type === 'pointer' || sequence.type === 'wheel') {
    return await mouse.perform(action as PointerAction | WheelAction);
  }
  const {value} = action as {value: string};
  const down = action.type === 'keyDown';
  const changed = await driver.helper.pressKey(value, down);
  if (down && changed) {
    pressed.push(value);
  } else if (!down) {
    const index = pressed.lastIndexOf(value);
    if (index >= 0) {
      pressed.splice(index, 1);
    }
  }
  return null;
}

/** Waits for the time, or less if the run is aborted; never rejects */
async function wait(ms: number, signal: AbortSignal): Promise<null> {
  try {
    await delay(ms, undefined, {signal});
  } catch {
    // aborted: the run failed, and nothing needs to wait any longer
  }
  return null;
}

function buildMouseHost(driver: LinuxDriver): MouseHost {
  return {
    helper: driver.helper,
    get pointerAt() {
      return driver.pointerAt;
    },
    set pointerAt(value) {
      driver.pointerAt = value;
    },
    getWindowOrigin: async () => await driver.getWindowOrigin(),
    getElementWindowOrigin: async (elementId) => await driver.getElementWindowOrigin(elementId),
    getElementCenterInWindow: async (elementId) => await driver.getElementCenterInWindow(elementId),
  };
}
