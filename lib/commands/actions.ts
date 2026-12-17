import type {ActionSequence, KeyAction} from '@appium/types';
import {errors} from 'appium/driver.js';

import type {LinuxDriver} from '../driver.js';
import {ensureKnownKey} from '../helper/keys.js';

declare module '../driver.js' {
  interface LinuxDriver {
    performActions(actions: ActionSequence[]): Promise<void>;
    releaseActions(): Promise<void>;
  }
}

/**
 * Runs W3C action sequences. Key sequences and pauses are supported; the keys go through the native helper.
 * The sequences are checked before anything runs, and the keys that a failing run pressed are released.
 *
 * @param actions - The action sequences; the actions of one tick of all sequences run together
 * @throws {errors.UnsupportedOperationError} If a sequence uses a pointer or the wheel, or the session offers no input injection
 * @throws {errors.InvalidArgumentError} If an action is malformed or presses a key that the US layout does not have
 */
export async function performActions(this: LinuxDriver, actions: ActionSequence[]): Promise<void> {
  const sequences = validate(actions);
  const needsInput = sequences.some((s) => s.actions.some((a) => a.type !== 'pause'));
  const input = needsInput ? await this.helper.getInput() : null;
  const ticks = Math.max(0, ...sequences.map((s) => s.actions.length));
  try {
    for (let tick = 0; tick < ticks; tick++) {
      let pauseMs = 0;
      for (const sequence of sequences) {
        const action = sequence.actions[tick];
        if (!action) {
          continue;
        }
        if (action.type === 'pause') {
          pauseMs = Math.max(pauseMs, action.duration ?? 0);
        } else {
          await input?.pressKey((action as {value: string}).value, action.type === 'keyDown');
        }
      }
      if (pauseMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
    }
  } catch (e) {
    // A failed run must not leave Ctrl or Shift pressed in the compositor
    await this.helper.releaseHeldKeys().catch(() => {});
    throw e;
  }
}

/** Releases the keys that action sequences hold; does nothing if no input was used */
export async function releaseActions(this: LinuxDriver): Promise<void> {
  await this.helper.releaseHeldKeys();
}

interface Sequence {
  type: 'none' | 'key';
  actions: (KeyAction | {type: 'pause'; duration?: number})[];
}

function validate(actions: ActionSequence[]): Sequence[] {
  if (!Array.isArray(actions)) {
    throw new errors.InvalidArgumentError('The actions must be an array of action sequences');
  }
  return actions.map((sequence) => {
    if (typeof sequence !== 'object' || sequence === null) {
      throw new errors.InvalidArgumentError('An action sequence must be an object');
    }
    if (sequence.type === 'pointer' || sequence.type === 'wheel') {
      throw new errors.UnsupportedOperationError(
        `The '${sequence.type}' input source is not supported yet; the driver does not know where windows are on the screen`,
      );
    }
    if (sequence.type !== 'key' && sequence.type !== 'none') {
      throw new errors.InvalidArgumentError(`Unknown input source type '${String((sequence as {type: string}).type)}'`);
    }
    if (typeof sequence.id !== 'string' || !Array.isArray(sequence.actions)) {
      throw new errors.InvalidArgumentError('An action sequence needs a string id and an array of actions');
    }
    for (const action of sequence.actions as Sequence['actions']) {
      validateAction(sequence.type, action);
    }
    return sequence as Sequence;
  });
}

function validateAction(type: 'key' | 'none', action: Sequence['actions'][number]): void {
  if (typeof action !== 'object' || action === null) {
    throw new errors.InvalidArgumentError('An action must be an object');
  }
  if (action.type === 'pause') {
    const {duration} = action;
    if (duration !== undefined && !(Number.isInteger(duration) && duration >= 0)) {
      throw new errors.InvalidArgumentError(`The pause duration '${String(duration)}' is not a non-negative integer`);
    }
    return;
  }
  if (type === 'none' || (action.type !== 'keyDown' && action.type !== 'keyUp')) {
    throw new errors.InvalidArgumentError(
      `Unknown action type '${String((action as {type: string}).type)}' for a '${type}' source`,
    );
  }
  if (typeof action.value !== 'string' || Array.from(action.value).length !== 1) {
    throw new errors.InvalidArgumentError('A key action needs a value of exactly one character');
  }
  ensureKnownKey(action.value);
}
