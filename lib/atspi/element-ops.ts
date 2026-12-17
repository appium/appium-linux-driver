import {ATSPI} from './transport.js';
import type {AtspiTransport, ObjectRef} from './transport.js';
import {walkTree} from './walker.js';
import type {NodeInfo} from './walker.js';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** AT-SPI `CoordType`. Under Wayland SCREEN is not a real global space, so WINDOW is the useful one */
export const CoordType = {Screen: 0, Window: 1, Parent: 2} as const;

/** Action names that mean "click", in order of preference */
const CLICK_ACTIONS = ['click', 'press', 'activate', 'jump', 'open'];

const call = <T>(t: AtspiTransport, ref: ObjectRef, iface: string, member: string, sig?: string, body?: unknown[]) =>
  t.call<T>(ref.bus, ref.path, `${ATSPI}.${iface}`, member, sig, body);

/** Reads a single node without its children */
export async function readNode(t: AtspiTransport, ref: ObjectRef): Promise<NodeInfo> {
  return await walkTree(t, ref, {maxDepth: 0});
}

export async function listActions(t: AtspiTransport, ref: ObjectRef): Promise<string[]> {
  const actions = await call<string[][]>(t, ref, 'Action', 'GetActions');
  return actions.map((a) => a[0]);
}

/** Runs the click-like action of the element; returns the name of the action, or null if it has none */
export async function clickViaAction(t: AtspiTransport, ref: ObjectRef): Promise<string | null> {
  const names = await listActions(t, ref);
  const lower = names.map((n) => n.toLowerCase());
  const preferred = CLICK_ACTIONS.map((a) => lower.indexOf(a)).find((i) => i >= 0);
  const index = preferred ?? (names.length > 0 ? 0 : -1);
  if (index < 0) {
    return null;
  }
  await call<boolean>(t, ref, 'Action', 'DoAction', 'i', [index]);
  return names[index];
}

export async function getExtents(
  t: AtspiTransport,
  ref: ObjectRef,
  coordType: number = CoordType.Window,
): Promise<Rect> {
  const [x, y, width, height] = await call<number[]>(t, ref, 'Component', 'GetExtents', 'u', [coordType]);
  return {x, y, width, height};
}

export async function getText(t: AtspiTransport, ref: ObjectRef): Promise<string> {
  return await call<string>(t, ref, 'Text', 'GetText', 'ii', [0, -1]);
}

export async function setTextContents(t: AtspiTransport, ref: ObjectRef, text: string): Promise<boolean> {
  return await call<boolean>(t, ref, 'EditableText', 'SetTextContents', 's', [text]);
}

export async function grabFocus(t: AtspiTransport, ref: ObjectRef): Promise<boolean> {
  return await call<boolean>(t, ref, 'Component', 'GrabFocus');
}

export async function getCurrentValue(t: AtspiTransport, ref: ObjectRef): Promise<number> {
  const v = await t.call<unknown>(ref.bus, ref.path, 'org.freedesktop.DBus.Properties', 'Get', 'ss', [
    `${ATSPI}.Value`,
    'CurrentValue',
  ]);
  return Number(Array.isArray(v) && Array.isArray(v[1]) ? v[1][0] : v);
}

/** Whether a D-Bus error means that the accessible object no longer exists */
export function isGoneError(e: unknown): boolean {
  const msg = (e as Error)?.message ?? '';
  return /UnknownObject|ServiceUnknown|NameHasNoOwner|NoReply|Disconnected|No such object/i.test(msg);
}
