import type {KeyAction} from '@appium/types';

/** Where a pointer move counts from: the window, the current pointer position, or the center of an element */
export type PointerOrigin = 'viewport' | 'pointer' | {element: string};

/** Waits for the duration, in milliseconds; none means no time */
export type PauseAction = {type: 'pause'; duration?: number};

/** Moves the pointer by `x` and `y` from the origin, in `duration` ms; `duration` is 0 for a jump */
export type PointerMoveAction = {type: 'pointerMove'; x: number; y: number; duration: number; origin: PointerOrigin};

/** An action of a mouse source that is not a pause */
export type PointerAction =
  | PointerMoveAction
  | {type: 'pointerDown' | 'pointerUp'; button: number}
  | {type: 'pointerCancel'};

/** A checked action sequence */
export type Sequence =
  | {type: 'none'; actions: PauseAction[]}
  | {type: 'key'; actions: (KeyAction | PauseAction)[]}
  | {type: 'pointer'; actions: (PointerAction | PauseAction)[]};

/** An action of a sequence that is not a pause */
export type InputAction = Exclude<Sequence['actions'][number], PauseAction>;
