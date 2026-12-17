import type {ActionSequence} from '@appium/types';

import {CoordType} from '../atspi/index.js';
import type {LinuxDriver} from '../driver.js';
import {durationOf, validateSequences} from './actions-validate.js';
import type {Sequence} from './actions-validate.js';
import {PointerRun} from './pointer-actions.js';
import type {PointerHost} from './pointer-actions.js';

declare module '../driver.js' {
  interface LinuxDriver {
    performActions(actions: ActionSequence[]): Promise<void>;
    releaseActions(): Promise<void>;
  }
}

/**
 * Runs W3C action sequences: key, mouse pointer and pause. The input goes through the native helper.
 * The sequences are checked before anything runs, and when a run fails the keys and buttons that it pressed are
 * released. The pointer needs to know where the window is on the screen, which only KDE (KWin) tells.
 *
 * @param actions - The action sequences; the actions of one tick of all sequences run together
 * @throws {errors.UnsupportedOperationError} If a sequence uses the wheel, a pen or touch, or the session offers
 *   no input injection or, for the pointer, no window positions
 * @throws {errors.InvalidArgumentError} If an action is malformed or presses a key that the compositor cannot type
 * @throws {errors.MoveTargetOutOfBoundsError} If a pointer move ends outside the screen
 */
export async function performActions(this: LinuxDriver, actions: ActionSequence[]): Promise<void> {
  const sequences = validateSequences(actions);
  const ticks = Math.max(0, ...sequences.map((s) => s.actions.length));
  // The keys that this run pressed and has not released, in the order of pressing
  const pressed: string[] = [];
  const pointer = new PointerRun(buildPointerHost(this));
  try {
    for (let tick = 0; tick < ticks; tick++) {
      const running: Promise<Error | null>[] = [];
      for (const sequence of sequences) {
        const action = sequence.actions[tick];
        if (action && action.type !== 'pause') {
          const timed = await perform(this, sequence, action, pressed, pointer);
          if (timed) {
            running.push(timed.finished);
          }
        }
      }
      const pauseMs = Math.max(
        0,
        ...sequences.map((s) => (s.actions[tick]?.type === 'pause' ? durationOf(s.actions[tick]) : 0)),
      );
      if (pauseMs > 0) {
        running.push(new Promise((resolve) => setTimeout(() => resolve(null), pauseMs)));
      }
      const failure = (await Promise.all(running)).find((outcome) => outcome !== null);
      if (failure) {
        throw failure;
      }
    }
  } catch (e) {
    // A failed run must not leave Ctrl or Shift pressed in the compositor; keys of earlier runs stay as they are
    for (const value of pressed.reverse()) {
      await this.helper.pressKey(value, false).catch(() => {});
    }
    await pointer.releasePressed();
    throw e;
  }
}

/** Releases the keys and mouse buttons that action sequences hold; does nothing if no input was used */
export async function releaseActions(this: LinuxDriver): Promise<void> {
  await this.helper.releaseHeldInput();
}

/** @returns A promise for the end of the action if it takes time, such as a pointer move over a duration; see `PointerRun.perform` */
async function perform(
  driver: LinuxDriver,
  sequence: Sequence,
  action: Exclude<Sequence['actions'][number], {type: 'pause'}>,
  pressed: string[],
  pointer: PointerRun,
): Promise<{finished: Promise<Error | null>} | null> {
  if (sequence.type === 'pointer') {
    return await pointer.perform(action as Parameters<PointerRun['perform']>[0]);
  }
  const {value} = action as {value: string};
  const down = action.type === 'keyDown';
  const changed = await driver.helper.pressKey(value, down);
  if (down && changed) {
    pressed.push(value);
  } else if (!down) {
    pressed.splice(pressed.lastIndexOf(value), 1);
  }
  return null;
}

function buildPointerHost(driver: LinuxDriver): PointerHost {
  return {
    helper: driver.helper,
    get pointerAt() {
      return driver.pointerAt;
    },
    set pointerAt(value) {
      driver.pointerAt = value;
    },
    getWindowOrigin: async () => await driver.getWindowOrigin(),
    getElementCenter: async (elementId) => {
      const rect = await driver.requireApp().atspi.getExtents(driver.elements.resolve(elementId), CoordType.Window);
      return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
    },
  };
}
