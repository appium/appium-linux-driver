import type {KeyAction} from '@appium/types';

/** Where a pointer move counts from: the window, the current pointer position, or the center of an element */
export type PointerOrigin = 'viewport' | 'pointer' | {element: string};

/** Waits for the duration, in milliseconds; none means no time */
export type PauseAction = {type: 'pause'; duration?: number};

/** Moves the pointer by `x` and `y` from the origin, in `duration` ms; `duration` is 0 for a jump */
export type PointerMoveAction = {type: 'pointerMove'; x: number; y: number; duration: number; origin: PointerOrigin};

/** Scrolls by `deltaX` and `deltaY` pixels, in `duration` ms, the window under `x` and `y` from the origin */
export type WheelScrollAction = {
  type: 'scroll';
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
  duration: number;
  /** A wheel does not count from the pointer */
  origin: Exclude<PointerOrigin, 'pointer'>;
};

/** An action of a wheel source that is not a pause */
export type WheelAction = WheelScrollAction;

/** An action of a mouse source that is not a pause */
export type PointerAction =
  | PointerMoveAction
  | {type: 'pointerDown' | 'pointerUp'; button: number}
  | {type: 'pointerCancel'};

/** A checked action sequence */
export type Sequence =
  | {type: 'none'; actions: PauseAction[]}
  | {type: 'key'; actions: (KeyAction | PauseAction)[]}
  | {type: 'pointer'; actions: (PointerAction | PauseAction)[]}
  | {type: 'wheel'; actions: (WheelAction | PauseAction)[]};

/** An action of a sequence that is not a pause */
export type InputAction = Exclude<Sequence['actions'][number], PauseAction>;
