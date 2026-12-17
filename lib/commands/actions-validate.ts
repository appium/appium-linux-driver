import type {ActionSequence, KeyAction} from '@appium/types';
import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';

import {ensureKnownKey} from '../helper/index.js';

/** The longest pause, and the longest run of pauses, that a command accepts: it blocks the session meanwhile */
const MAX_PAUSE_MS = 5 * 60 * 1000;
const MAX_TOTAL_PAUSE_MS = 10 * 60 * 1000;
const MAX_ACTIONS = 10_000;
/** The mouse buttons of W3C: left, middle, right, back, forward */
const MAX_BUTTON = 4;

/** Where a pointer move counts from: the window, the current pointer position, or the center of an element */
export type PointerOrigin = 'viewport' | 'pointer' | {element: string};

export type PointerAction =
  | {type: 'pointerMove'; x: number; y: number; duration: number; origin: PointerOrigin}
  | {type: 'pointerDown' | 'pointerUp'; button: number}
  | {type: 'pointerCancel'};

type PauseAction = {type: 'pause'; duration?: number};

/** A checked action sequence */
export type Sequence =
  | {type: 'none'; actions: PauseAction[]}
  | {type: 'key'; actions: (KeyAction | PauseAction)[]}
  | {type: 'pointer'; actions: (PointerAction | PauseAction)[]};

/**
 * Checks the sequences of a `performActions` request, so that nothing runs if any action is malformed.
 *
 * @param actions - The action sequences as the client sent them
 * @returns The sequences, with the defaults of pointer moves filled in
 * @throws {errors.InvalidArgumentError} If a sequence or an action is malformed, or there are too many or too long
 * @throws {errors.UnsupportedOperationError} If a sequence uses the wheel, or a pointer that is not a mouse
 */
export function validateSequences(actions: ActionSequence[]): Sequence[] {
  if (!Array.isArray(actions)) {
    throw new errors.InvalidArgumentError('The actions must be an array of action sequences');
  }
  const sequences = actions.map(validateSequence);
  const count = sequences.reduce((sum, s) => sum + s.actions.length, 0);
  if (count > MAX_ACTIONS) {
    throw new errors.InvalidArgumentError(`At most ${MAX_ACTIONS} actions are accepted, got ${count}`);
  }
  const ticks = Math.max(0, ...sequences.map((s) => s.actions.length));
  let totalMs = 0;
  for (let tick = 0; tick < ticks; tick++) {
    totalMs += Math.max(0, ...sequences.map((s) => durationOf(s.actions[tick])));
  }
  if (totalMs > MAX_TOTAL_PAUSE_MS) {
    throw new errors.InvalidArgumentError(`The pauses add up to ${totalMs} ms, more than ${MAX_TOTAL_PAUSE_MS} ms`);
  }
  return sequences;
}

/** @returns How long the action takes by itself: a pause, or a pointer move over time */
export function durationOf(action: Sequence['actions'][number] | undefined): number {
  if (action?.type === 'pause') {
    return action.duration ?? 0;
  }
  return action?.type === 'pointerMove' ? action.duration : 0;
}

function validateSequence(sequence: ActionSequence): Sequence {
  if (typeof sequence !== 'object' || sequence === null) {
    throw new errors.InvalidArgumentError('An action sequence must be an object');
  }
  const type = sequence.type as string;
  if (type === 'wheel') {
    throw new errors.UnsupportedOperationError(`The 'wheel' input source is not supported yet`);
  }
  if (type !== 'key' && type !== 'none' && type !== 'pointer') {
    throw new errors.InvalidArgumentError(`Unknown input source type '${type}'`);
  }
  if (typeof sequence.id !== 'string' || !Array.isArray(sequence.actions)) {
    throw new errors.InvalidArgumentError('An action sequence needs a string id and an array of actions');
  }
  if (type === 'pointer') {
    ensureMouse((sequence as {parameters?: {pointerType?: unknown}}).parameters?.pointerType);
  }
  const checked = (sequence.actions as unknown[]).map((action) => validateAction(type, action));
  return {type, actions: checked} as Sequence;
}

function ensureMouse(pointerType: unknown): void {
  if (pointerType === undefined || pointerType === 'mouse') {
    return;
  }
  if (pointerType === 'pen' || pointerType === 'touch') {
    throw new errors.UnsupportedOperationError(`The '${pointerType}' pointer is not supported, only 'mouse'`);
  }
  throw new errors.InvalidArgumentError(`Unknown pointer type '${JSON.stringify(pointerType)}'`);
}

function validateAction(source: string, action: unknown): Sequence['actions'][number] {
  if (typeof action !== 'object' || action === null) {
    throw new errors.InvalidArgumentError('An action must be an object');
  }
  const {type} = action as {type: string};
  if (type === 'pause') {
    return {type, duration: readDuration((action as PauseAction).duration, 'pause')} as PauseAction;
  }
  if (source === 'key' && (type === 'keyDown' || type === 'keyUp')) {
    const {value} = action as {value: unknown};
    if (typeof value !== 'string' || Array.from(value).length !== 1) {
      throw new errors.InvalidArgumentError('A key action needs a value of exactly one character');
    }
    ensureKnownKey(value);
    return action as KeyAction;
  }
  if (source === 'pointer') {
    const pointerAction = validatePointerAction(type, action as Record<string, unknown>);
    if (pointerAction) {
      return pointerAction;
    }
  }
  throw new errors.InvalidArgumentError(`Unknown action type '${String(type)}' for a '${source}' source`);
}

function validatePointerAction(type: string, action: Record<string, unknown>): PointerAction | null {
  switch (type) {
    case 'pointerDown':
    case 'pointerUp': {
      const {button} = action;
      if (!Number.isInteger(button) || (button as number) < 0 || (button as number) > MAX_BUTTON) {
        throw new errors.InvalidArgumentError(
          `The button '${String(button)}' is not an integer from 0 to ${MAX_BUTTON}`,
        );
      }
      return {type, button: button as number};
    }
    case 'pointerMove': {
      const {x, y} = action;
      if (!Number.isInteger(x) || !Number.isInteger(y)) {
        throw new errors.InvalidArgumentError('A pointerMove needs whole numbers x and y');
      }
      return {
        type,
        x: x as number,
        y: y as number,
        duration: readDuration(action.duration, 'pointerMove') ?? 0,
        origin: readOrigin(action.origin),
      };
    }
    case 'pointerCancel':
      return {type};
    default:
      return null;
  }
}

function readDuration(duration: unknown, name: string): number | undefined {
  if (
    duration !== undefined &&
    !(Number.isInteger(duration) && (duration as number) >= 0 && (duration as number) <= MAX_PAUSE_MS)
  ) {
    throw new errors.InvalidArgumentError(
      `The ${name} duration '${JSON.stringify(duration)}' is not an integer from 0 to ${MAX_PAUSE_MS}`,
    );
  }
  return duration as number | undefined;
}

function readOrigin(origin: unknown): PointerOrigin {
  if (origin === undefined || origin === 'viewport') {
    return 'viewport';
  }
  if (origin === 'pointer') {
    return 'pointer';
  }
  const element = typeof origin === 'object' && origin !== null ? util.unwrapElement(origin as never) : null;
  if (typeof element !== 'string' || !element) {
    throw new errors.InvalidArgumentError(
      `The origin '${JSON.stringify(origin)}' is not viewport, pointer or an element`,
    );
  }
  return {element};
}
