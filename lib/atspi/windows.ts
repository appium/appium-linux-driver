import {createHash} from 'node:crypto';

import {isGoneError} from './element-ops.js';
import {getRoleName} from './roles.js';
import {ATSPI, callObject, createRef, getRefKey, isNullRef, unwrapVariant} from './transport.js';
import type {AtspiTransport, ObjectRef} from './transport.js';
import {readDetails, readRole, walkTree} from './walker.js';
import type {NodeInfo, WalkOptions} from './walker.js';

/** Roles of top-level objects that users see as windows; other top-level objects (menus, tooltips) are transient */
const WINDOW_ROLES: ReadonlySet<string> = new Set(['frame', 'window', 'dialog', 'alert', 'file chooser']);

/** A top-level window of an application */
export interface WindowInfo {
  /** Stable for as long as the window exists; derived from its accessible object */
  handle: string;
  ref: ObjectRef;
  name: string;
  /** Whether the toolkit reports it as the active (focused) window */
  active: boolean;
  /** Whether the toolkit reports it as iconified (minimized) */
  minimized: boolean;
  /** Neither on the screen nor iconified, as Qt reports a window that was hidden and not destroyed */
  hidden: boolean;
}

/** Thrown when the window that a scope refers to does not exist (anymore) */
export class WindowGoneError extends Error {
  constructor(message = 'The window no longer exists') {
    super(message);
    this.name = 'WindowGoneError';
  }
}

/** @returns Whether the role is one of a window, as opposed to a transient top-level object such as a menu */
export const isWindowRole = (roleName: string): boolean => WINDOW_ROLES.has(roleName);

/** @returns The W3C window handle of a top-level accessible object */
export const buildWindowHandle = (ref: ObjectRef): string =>
  createHash('sha1').update(getRefKey(ref)).digest('hex').slice(0, 16);

/**
 * @param t - The AT-SPI bus transport
 * @param appRef - Root accessible of the application
 * @returns The windows of the application, in the order the toolkit reports them
 */
export async function listWindows(t: AtspiTransport, appRef: ObjectRef): Promise<WindowInfo[]> {
  // Role, name and states are all that is needed to tell windows apart
  const top = await walkTree(t, appRef, {maxDepth: 1, fields: {props: ['Name'], states: true, interfaces: false}});
  return top.children
    .filter((n) => isWindowRole(n.roleName))
    .map((n) => ({
      handle: buildWindowHandle(n.ref),
      ref: n.ref,
      name: n.name,
      active: n.states.includes('active'),
      minimized: n.states.includes('iconified'),
      hidden: !['showing', 'visible', 'iconified'].some((state) => n.states.includes(state)),
    }));
}

/** The most parents that are followed up from an element, which stops a cycle of a broken tree */
const MAX_PARENTS = 512;

/**
 * @param t - The AT-SPI bus transport
 * @param appRef - Root accessible of the application
 * @param ref - An accessible object of the application
 * @returns The window that contains the object, or null if it is in a transient top-level object such as a menu
 */
export async function findWindowOf(t: AtspiTransport, appRef: ObjectRef, ref: ObjectRef): Promise<WindowInfo | null> {
  let top = ref;
  for (let depth = 0; depth < MAX_PARENTS; depth++) {
    const parent = await readParent(t, top);
    if (!parent || isNullRef(parent) || getRefKey(parent) === getRefKey(appRef)) {
      const key = getRefKey(top);
      return (await listWindows(t, appRef)).find((w) => getRefKey(w.ref) === key) ?? null;
    }
    top = parent;
  }
  return null;
}

/** Qt marks the current item focused even when a different widget has the keyboard. */
export async function hasKeyboardFocus(t: AtspiTransport, appRef: ObjectRef, ref: ObjectRef): Promise<boolean> {
  const fields = {props: [], states: true, interfaces: false};
  const {states} = await readDetails(t, ref, fields);
  if (!states.includes('focused')) {
    return false;
  }
  const role = getRoleName(await readRole(t, ref));
  // An AdwPasswordEntryRow exposes an editable field as a list item. Unlike a
  // Qt view's current index, it receives keyboard input itself.
  const editableRow =
    role === 'list item' &&
    (await readDetails(t, ref, {props: [], states: false, interfaces: true})).interfaces.includes('EditableText');
  let needsView = !editableRow && ['table cell', 'tree item', 'list item'].includes(role);
  let current = ref;
  const seen = new Set<string>();
  for (let depth = 0; depth < MAX_PARENTS; depth++) {
    const key = getRefKey(current);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    const parent = await readParent(t, current);
    if (!parent || isNullRef(parent)) {
      return false;
    }
    if (getRefKey(parent) === getRefKey(appRef)) {
      // A top-level QWidget can be a filler, outside the roles used to list windows.
      const top = await readDetails(t, current, fields);
      return !needsView && top.states.includes('active') && !top.states.includes('iconified');
    }
    if (
      needsView &&
      ['table', 'tree', 'tree table', 'list', 'list box'].includes(getRoleName(await readRole(t, parent)))
    ) {
      if (!(await readDetails(t, parent, fields)).states.includes('focused')) {
        return false;
      }
      needsView = false;
    }
    current = parent;
  }
  return false;
}

/**
 * @param t - The AT-SPI bus transport
 * @param appRef - Root accessible of the application
 * @param window - The window to scope to; null for the whole application
 * @returns The top-level objects that belong to the window: itself plus the transient ones (menus, popovers,
 *   tooltips), which would otherwise vanish from lookups as soon as they open; null for the whole application
 * @throws {WindowGoneError} If the window is not a top-level object of the application
 */
export async function listScopeChildren(
  t: AtspiTransport,
  appRef: ObjectRef,
  window: ObjectRef | null,
): Promise<ObjectRef[] | null> {
  if (!window) {
    return null;
  }
  // Only the role and the ref of the top-level objects matter here
  const top = await walkTree(t, appRef, {maxDepth: 1, fields: {props: [], states: false, interfaces: false}});
  const key = getRefKey(window);
  if (!top.children.some((n) => getRefKey(n.ref) === key)) {
    throw new WindowGoneError();
  }
  return top.children.filter((n) => getRefKey(n.ref) === key || !isWindowRole(n.roleName)).map((n) => n.ref);
}

/**
 * Walks the part of the application that belongs to a window (see `listScopeChildren`).
 *
 * @param t - The AT-SPI bus transport
 * @param appRef - Root accessible of the application
 * @param window - The window to scope to; null walks the whole application
 * @param options - Walk options
 * @returns The application node whose children are the scoped top-level objects
 * @throws {WindowGoneError} If the window is not a top-level object of the application
 */
export async function walkWindowScope(
  t: AtspiTransport,
  appRef: ObjectRef,
  window: ObjectRef | null,
  options: WalkOptions = {},
): Promise<NodeInfo> {
  if (!window) {
    return await walkTree(t, appRef, options);
  }
  const [root, kept] = await Promise.all([
    walkTree(t, appRef, {...options, maxDepth: 0}),
    listScopeChildren(t, appRef, window),
  ]);
  const key = getRefKey(window);
  const children = await Promise.all(
    (kept ?? []).map(async (ref) => {
      try {
        return await walkTree(t, ref, options);
      } catch (e) {
        if (!isGoneError(e)) {
          throw e;
        }
        if (getRefKey(ref) === key) {
          throw new WindowGoneError();
        }
        return null; // a menu or popover that closed in the meantime
      }
    }),
  );
  return {...root, children: children.filter((c): c is NodeInfo => c !== null)};
}

async function readParent(t: AtspiTransport, ref: ObjectRef): Promise<ObjectRef | null> {
  const variant = await callObject<unknown>(t, ref, 'org.freedesktop.DBus.Properties', 'Get', 'ss', [
    `${ATSPI}.Accessible`,
    'Parent',
  ]);
  const value = unwrapVariant<[string, string] | undefined>(variant);
  return Array.isArray(value) ? createRef(value[0], value[1]) : null;
}
