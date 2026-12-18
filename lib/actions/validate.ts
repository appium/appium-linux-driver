import type {ActionSequence} from '@appium/types';
import {errors} from 'appium/driver.js';

import {MAX_ACTIONS, MAX_SOURCES, MAX_TOTAL_PAUSE_MS, readDuration} from './limits.js';
import type {PauseAction, Sequence} from './types.js';
import {validateKeyAction} from './validate-key.js';
import {ensureMouse, validatePointerAction} from './validate-pointer.js';
import {validateWheelAction} from './validate-wheel.js';

/** The rules of an input source: what its sequence may say, and how to check an action that is not a pause */
interface SourceRules {
  checkSequence?(sequence: ActionSequence): void;
  checkAction(type: string, action: Record<string, unknown>): Sequence['actions'][number] | null;
}

const SOURCES: Record<Sequence['type'], SourceRules> = {
  none: {checkAction: () => null},
  key: {checkAction: validateKeyAction},
  pointer: {
    checkSequence: (sequence) => ensureMouse((sequence as {parameters?: unknown}).parameters),
    checkAction: validatePointerAction,
  },
  wheel: {checkAction: validateWheelAction},
};

/**
 * Checks the sequences of a `performActions` request, so that nothing runs if any action is malformed.
 *
 * @param actions - The action sequences as the client sent them
 * @returns The sequences, with the defaults of pointer moves filled in
 * @throws {errors.InvalidArgumentError} If a sequence or an action is malformed, or there are too many or too long
 * @throws {errors.UnsupportedOperationError} If a sequence uses a pointer that is not a mouse, there is more than
 *   one pointer source or more than one wheel source, or a move or scroll over time shares a tick with another action
 *   that moves the pointer
 */
export function validateSequences(actions: ActionSequence[]): Sequence[] {
  if (!Array.isArray(actions)) {
    throw new errors.InvalidArgumentError('The actions must be an array of action sequences');
  }
  if (actions.length > MAX_SOURCES) {
    throw new errors.InvalidArgumentError(`At most ${MAX_SOURCES} input sources are accepted, got ${actions.length}`);
  }
  const sequences = actions.map(validateSequence);
  for (const type of ['pointer', 'wheel'] as const) {
    if (sequences.filter((s) => s.type === type).length > 1) {
      throw new errors.UnsupportedOperationError(`Only one mouse is supported, so one ${type} input source`);
    }
  }
  const count = sequences.reduce((sum, s) => sum + s.actions.length, 0);
  if (count > MAX_ACTIONS) {
    throw new errors.InvalidArgumentError(`At most ${MAX_ACTIONS} actions are accepted, got ${count}`);
  }
  const ticks = Math.max(0, ...sequences.map((s) => s.actions.length));
  let totalMs = 0;
  for (let tick = 0; tick < ticks; tick++) {
    totalMs += Math.max(0, ...sequences.map((s) => getDuration(s.actions[tick])));
  }
  if (totalMs > MAX_TOTAL_PAUSE_MS) {
    throw new errors.InvalidArgumentError(`The pauses add up to ${totalMs} ms, more than ${MAX_TOTAL_PAUSE_MS} ms`);
  }
  checkMouseOverlap(sequences);
  return sequences;
}

/** @returns How long the action takes by itself: a pause, or a pointer move over time */
export function getDuration(action: Sequence['actions'][number] | undefined): number {
  if (action?.type === 'pause') {
    return action.duration ?? 0;
  }
  return action?.type === 'pointerMove' || action?.type === 'scroll' ? action.duration : 0;
}

/**
 * The pointer and the wheel are one mouse: a move or scroll over time in the same tick as another action that moves
 * the pointer would drag it to and fro, and the wheel would turn under whichever window it is over at the time.
 */
function checkMouseOverlap(sequences: Sequence[]): void {
  const ticks = Math.max(0, ...sequences.map((s) => s.actions.length));
  for (let tick = 0; tick < ticks; tick++) {
    const moving = sequences
      .filter((s) => s.type === 'pointer' || s.type === 'wheel')
      .map((s) => s.actions[tick])
      .filter((a) => a?.type === 'pointerMove' || a?.type === 'scroll');
    if (moving.length > 1 && moving.some((a) => getDuration(a) > 0)) {
      throw new errors.UnsupportedOperationError(
        'A pointer move or scroll over time cannot run in the same tick as another that moves the pointer',
      );
    }
  }
}

function validateSequence(sequence: ActionSequence): Sequence {
  if (typeof sequence !== 'object' || sequence === null) {
    throw new errors.InvalidArgumentError('An action sequence must be an object');
  }
  const type = sequence.type as string;
  if (!Object.hasOwn(SOURCES, type)) {
    throw new errors.InvalidArgumentError(`Unknown input source type '${type}'`);
  }
  if (typeof sequence.id !== 'string' || !Array.isArray(sequence.actions)) {
    throw new errors.InvalidArgumentError('An action sequence needs a string id and an array of actions');
  }
  const rules = SOURCES[type as Sequence['type']];
  rules.checkSequence?.(sequence);
  const checked = (sequence.actions as unknown[]).map((action) => validateAction(type, rules, action));
  return {type, actions: checked} as Sequence;
}

function validateAction(source: string, rules: SourceRules, action: unknown): Sequence['actions'][number] {
  if (typeof action !== 'object' || action === null) {
    throw new errors.InvalidArgumentError('An action must be an object');
  }
  const {type} = action as {type: string};
  if (type === 'pause') {
    return {type, duration: readDuration((action as PauseAction).duration, 'pause')};
  }
  const checked = rules.checkAction(type, action as Record<string, unknown>);
  if (!checked) {
    throw new errors.InvalidArgumentError(`Unknown action type '${String(type)}' for a '${source}' source`);
  }
  return checked;
}
