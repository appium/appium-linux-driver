import {decodeStates} from './states.js';
import {ATSPI, callObject, unwrapVariant} from './transport.js';
import type {AtspiTransport, ObjectRef} from './transport.js';

/** Element bounds in the coordinate space given by `CoordType` */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** AT-SPI `CoordType`. Under Wayland SCREEN is not a real global space, so WINDOW is the useful one */
export const CoordType = {Screen: 0, Window: 1, Parent: 2} as const;

/** The action that a click ran */
export interface ClickResult {
  action: string;
  /** False if the application reported that the action failed */
  succeeded: boolean;
}

/** Action names that mean "click", in order of preference. A click on a GTK 4 editable label runs the last one */
const CLICK_ACTIONS = ['click', 'press', 'activate', 'jump', 'open', 'editing.start'];

/** What a click on the arrow of a GTK 4 tree expander runs. GTK also lists it for a row without an arrow */
const EXPANDER_ACTION = 'listitem.toggle-expand';

/** @returns The non-localized names of the AT-SPI actions the object supports */
export async function listActions(t: AtspiTransport, ref: ObjectRef): Promise<string[]> {
  // GetActions only has localized names; GetName gives the stable ones that CLICK_ACTIONS refers to
  const count = (await call<string[][]>(t, ref, 'Action', 'GetActions')).length;
  return await Promise.all(
    Array.from({length: count}, async (_, i) => await call<string>(t, ref, 'Action', 'GetName', 'i', [i])),
  );
}

/**
 * Runs the click-like action of the element: one of `CLICK_ACTIONS`, else `EXPANDER_ACTION` if the element can be
 * expanded, else the first that is no widget command.
 *
 * @returns The action that was run, or null if the element has none
 */
export async function clickViaAction(t: AtspiTransport, ref: ObjectRef): Promise<ClickResult | null> {
  let names: string[];
  try {
    names = await listActions(t, ref);
  } catch (e) {
    if (/UnknownMethod|UnknownInterface|No such interface/i.test((e as Error).message ?? '')) {
      return null; // the object has no Action interface
    }
    throw e;
  }
  const lower = names.map((n) => n.toLowerCase());
  let index = CLICK_ACTIONS.map((a) => lower.indexOf(a)).find((i) => i >= 0) ?? -1;
  const expander = lower.indexOf(EXPANDER_ACTION);
  if (index < 0 && expander >= 0 && (await isExpandable(t, ref))) {
    index = expander;
  }
  if (index < 0) {
    index = names.findIndex((n) => !isWidgetCommand(n));
  }
  if (index < 0) {
    return null;
  }
  const succeeded = await call<boolean>(t, ref, 'Action', 'DoAction', 'i', [index]);
  return {action: names[index], succeeded};
}

/**
 * @param coordType - Coordinate space of the result; `CoordType.Window` by default
 * @returns The bounds of the element
 */
export async function getExtents(
  t: AtspiTransport,
  ref: ObjectRef,
  coordType: number = CoordType.Window,
): Promise<Rect> {
  const [x, y, width, height] = await call<number[]>(t, ref, 'Component', 'GetExtents', 'u', [coordType]);
  return {x, y, width, height};
}

/** @returns The whole text of an element that implements the `Text` interface */
export async function getText(t: AtspiTransport, ref: ObjectRef): Promise<string> {
  return await call<string>(t, ref, 'Text', 'GetText', 'ii', [0, -1]);
}

/** @returns Whether the element accepted the new text (`EditableText` interface) */
export async function setTextContents(t: AtspiTransport, ref: ObjectRef, text: string): Promise<boolean> {
  return await call<boolean>(t, ref, 'EditableText', 'SetTextContents', 's', [text]);
}

/** @returns Whether the element took the keyboard focus */
export async function grabFocus(t: AtspiTransport, ref: ObjectRef): Promise<boolean> {
  return await call<boolean>(t, ref, 'Component', 'GrabFocus');
}

/** @returns The current value of an element that implements the `Value` interface */
export async function getCurrentValue(t: AtspiTransport, ref: ObjectRef): Promise<number> {
  const v = await callObject<unknown>(t, ref, 'org.freedesktop.DBus.Properties', 'Get', 'ss', [
    `${ATSPI}.Value`,
    'CurrentValue',
  ]);
  return Number(unwrapVariant(v));
}

/** Whether a D-Bus error means that the accessible object no longer exists */
export function isGoneError(e: unknown): boolean {
  const msg = (e as Error)?.message ?? '';
  return /UnknownObject|ServiceUnknown|NameHasNoOwner|NoReply|Disconnected|No such object|does not exist|Connection closed/i.test(
    `${(e as {dbusName?: string})?.dbusName ?? ''} ${msg}`,
  );
}

/**
 * GTK 4 lists the commands of a widget and of its action groups as actions, named `prefix.name`: `clipboard.copy` for
 * a label, `window.close` for a window. It lists them in no fixed order, so the first one is not a click.
 */
const isWidgetCommand = (action: string): boolean => action.includes('.');

/**
 * GTK 4 sets the `expandable` state on a tree expander that shows an arrow. It keeps the state when a list reuses the
 * expander for a row without an arrow, unless the application unsets its list row first.
 */
const isExpandable = async (t: AtspiTransport, ref: ObjectRef): Promise<boolean> =>
  decodeStates(await call<number[]>(t, ref, 'Accessible', 'GetState')).includes('expandable');

const call = <T>(t: AtspiTransport, ref: ObjectRef, iface: string, member: string, sig?: string, body?: unknown[]) =>
  callObject<T>(t, ref, `${ATSPI}.${iface}`, member, sig, body);
