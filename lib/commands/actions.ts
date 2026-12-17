import type {ActionSequence, KeyAction} from '@appium/types';
import {errors} from 'appium/driver.js';

import type {LinuxDriver} from '../driver.js';
import {ensureKnownKey} from '../helper/index.js';

declare module '../driver.js' {
  interface LinuxDriver {
    performActions(actions: ActionSequence[]): Promise<void>;
    releaseActions(): Promise<void>;
  }
}

/**
 * Runs W3C action sequences. Key sequences and pauses are supported; the keys go through the native helper.
 * The sequences are checked before anything runs, and when a run fails the keys that it pressed are released.
 *
 * @param actions - The action sequences; the actions of one tick of all sequences run together
 * @throws {errors.UnsupportedOperationError} If a sequence uses a pointer or the wheel, or the session offers no input injection
 * @throws {errors.InvalidArgumentError} If an action is malformed or presses a key that the US layout does not have
 */
export async function performActions(this: LinuxDriver, actions: ActionSequence[]): Promise<void> {
  const sequences = validate(actions);
  const ticks = Math.max(0, ...sequences.map((s) => s.actions.length));
  // The keys that this run pressed and has not released, in the order of pressing
  const pressed: string[] = [];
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
          continue;
        }
        const {value} = action as {value: string};
        const down = action.type === 'keyDown';
        const changed = await this.helper.pressKey(value, down);
        if (down && changed) {
          pressed.push(value);
        } else if (!down) {
          pressed.splice(pressed.lastIndexOf(value), 1);
        }
      }
      if (pauseMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
    }
  } catch (e) {
    // A failed run must not leave Ctrl or Shift pressed in the compositor; keys of earlier runs stay as they are
    for (const value of pressed.reverse()) {
      await this.helper.pressKey(value, false).catch(() => {});
    }
    throw e;
  }
}

/** Releases the keys that action sequences hold; does nothing if no input was used */
export async function releaseActions(this: LinuxDriver): Promise<void> {
  await this.helper.releaseHeldKeys();
}

/** The longest pause, and the longest run of pauses, that a command accepts: it blocks the session meanwhile */
const MAX_PAUSE_MS = 5 * 60 * 1000;
const MAX_TOTAL_PAUSE_MS = 10 * 60 * 1000;
const MAX_ACTIONS = 10_000;

interface Sequence {
  type: 'none' | 'key';
  actions: (KeyAction | {type: 'pause'; duration?: number})[];
}

function validate(actions: ActionSequence[]): Sequence[] {
  if (!Array.isArray(actions)) {
    throw new errors.InvalidArgumentError('The actions must be an array of action sequences');
  }
  const sequences = actions.map((sequence) => {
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
  ensureWithinLimits(sequences);
  return sequences;
}

function ensureWithinLimits(sequences: Sequence[]): void {
  const count = sequences.reduce((sum, s) => sum + s.actions.length, 0);
  if (count > MAX_ACTIONS) {
    throw new errors.InvalidArgumentError(`At most ${MAX_ACTIONS} actions are accepted, got ${count}`);
  }
  const ticks = Math.max(0, ...sequences.map((s) => s.actions.length));
  let totalMs = 0;
  for (let tick = 0; tick < ticks; tick++) {
    totalMs += Math.max(0, ...sequences.map((s) => pauseOf(s.actions[tick])));
  }
  if (totalMs > MAX_TOTAL_PAUSE_MS) {
    throw new errors.InvalidArgumentError(`The pauses add up to ${totalMs} ms, more than ${MAX_TOTAL_PAUSE_MS} ms`);
  }
}

function pauseOf(action: Sequence['actions'][number] | undefined): number {
  return action?.type === 'pause' ? (action.duration ?? 0) : 0;
}

function validateAction(type: 'key' | 'none', action: Sequence['actions'][number]): void {
  if (typeof action !== 'object' || action === null) {
    throw new errors.InvalidArgumentError('An action must be an object');
  }
  if (action.type === 'pause') {
    const {duration} = action;
    if (duration !== undefined && !(Number.isInteger(duration) && duration >= 0 && duration <= MAX_PAUSE_MS)) {
      throw new errors.InvalidArgumentError(
        `The pause duration '${String(duration)}' is not an integer from 0 to ${MAX_PAUSE_MS}`,
      );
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
