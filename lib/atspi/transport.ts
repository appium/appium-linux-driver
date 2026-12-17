import path from 'node:path';

import {fs} from 'appium/support.js';
import dbus from 'dbus-native';
import type {MessageBus} from 'dbus-native';

/** Prefix of the AT-SPI D-Bus interface names */
export const ATSPI = 'org.a11y.atspi';
const A11Y_BUS_NAME = 'org.a11y.Bus';
const DEFAULT_CALL_TIMEOUT_MS = 10_000;

const REF_DATA: unique symbol = Symbol('ObjectRef');

/**
 * An accessible object. Nothing but this module looks inside (bus name plus object path): everyone else stores it,
 * compares it by `getRefKey` and hands it back.
 */
export interface ObjectRef {
  readonly [REF_DATA]: {readonly bus: string; readonly path: string};
}

/** Object path that AT-SPI uses for a missing object */
export const NULL_PATH = '/org/a11y/atspi/null';

/** @returns The reference to the object with the given bus name and path */
export const createRef = (bus: string, path: string): ObjectRef => ({[REF_DATA]: {bus, path}});

/** Root of the AT-SPI registry; its children are the running applications */
export const REGISTRY_ROOT: ObjectRef = createRef('org.a11y.atspi.Registry', '/org/a11y/atspi/accessible/root');

/** @returns The unique bus name that owns the object */
export const getRefBus = (ref: ObjectRef): string => ref[REF_DATA].bus;
/** @returns The object path */
export const getRefPath = (ref: ObjectRef): string => ref[REF_DATA].path;
/** Stable string key of an accessible object */
export const getRefKey = (ref: ObjectRef): string => `${getRefBus(ref)}${getRefPath(ref)}`;
/** Whether the reference points to no object */
export const isNullRef = (ref: ObjectRef): boolean => !getRefBus(ref) || getRefPath(ref) === NULL_PATH;

/**
 * Calls a method of an AT-SPI interface of the object.
 *
 * @param t - The AT-SPI bus transport
 * @param ref - The accessible object
 * @param iface - Full interface name
 * @param member - Method name (or `Get`/`GetAll` of the properties interface)
 * @param signature - D-Bus signature of `body`
 * @param body - Method arguments
 */
export const callObject = <T>(
  t: AtspiTransport,
  ref: ObjectRef,
  iface: string,
  member: string,
  signature?: string,
  body?: unknown[],
): Promise<T> => t.call<T>(getRefBus(ref), getRefPath(ref), iface, member, signature, body);

/** Minimal D-Bus call surface; lets the tree logic run against a fake in unit tests */
export interface AtspiTransport {
  /**
   * Calls a D-Bus method.
   *
   * @param dest - Bus name of the callee
   * @param path - Object path
   * @param iface - Interface name
   * @param member - Method name
   * @param signature - D-Bus signature of `body`
   * @param body - Method arguments
   */
  call<T = unknown>(
    dest: string,
    path: string,
    iface: string,
    member: string,
    signature?: string,
    body?: unknown[],
  ): Promise<T>;
  /** Closes the underlying connection */
  close(): void;
}

/** Unwraps the `[signature, [value]]` shape that dbus-native uses for variants */
export function unwrapVariant<T = unknown>(variant: unknown): T {
  return (Array.isArray(variant) && Array.isArray(variant[1]) ? variant[1][0] : variant) as T;
}

/** The AT-SPI bus is a separate D-Bus bus whose address is published on the session bus */
export interface AtspiConnection {
  /** Calls on the AT-SPI bus */
  readonly a11y: AtspiTransport;
  /** Calls on the session bus */
  readonly session: AtspiTransport;
  /** Closes both connections */
  close(): void;
}

/**
 * Connects to the session bus, asks it for the AT-SPI bus address and connects to that bus.
 *
 * @param timeoutMs - Per-call timeout, 10 s by default
 * @throws {Error} If there is no session bus or at-spi2-core is not running
 */
export async function connectAtspi(timeoutMs?: number): Promise<AtspiConnection> {
  const busAddress = await resolveSessionBusAddress();
  if (!busAddress) {
    throw new Error(
      'DBUS_SESSION_BUS_ADDRESS is not set and there is no $XDG_RUNTIME_DIR/bus. Start Appium inside the desktop ' +
        'session (or under `dbus-run-session`) of the user that owns the apps to automate.',
    );
  }
  const session = new DbusNativeTransport(dbus.sessionBus({busAddress}), timeoutMs);
  let address: string;
  try {
    address = await session.call<string>(A11Y_BUS_NAME, '/org/a11y/bus', 'org.a11y.Bus', 'GetAddress');
  } catch (e) {
    session.close();
    throw new Error(
      `Cannot reach the AT-SPI bus launcher '${A11Y_BUS_NAME}' on the session bus (${(e as Error).message}). ` +
        `Install and start at-spi2-core.`,
      {cause: e},
    );
  }
  let a11y: DbusNativeTransport;
  try {
    a11y = new DbusNativeTransport(dbus.createClient({busAddress: address, authMethods: ['EXTERNAL']}), timeoutMs);
  } catch (e) {
    session.close();
    throw e;
  }
  return {a11y, session, close: () => (a11y.close(), session.close())};
}

/**
 * Tells toolkits that an assistive technology is running. Qt and Chromium only expose their accessibility
 * tree when this bus-level flag is set before they start (or while they run, for most toolkits).
 *
 * @param session - The session bus transport
 */
export async function enableAccessibility(session: AtspiTransport): Promise<void> {
  const props = 'org.freedesktop.DBus.Properties';
  try {
    // Setting the flag also persists toolkit-accessibility in the user's settings, so leave it alone if it is on
    const enabled = unwrapVariant(
      await session.call(A11Y_BUS_NAME, '/org/a11y/bus', props, 'Get', 'ss', ['org.a11y.Status', 'IsEnabled']),
    );
    if (enabled === true) {
      return;
    }
    await session.call(A11Y_BUS_NAME, '/org/a11y/bus', props, 'Set', 'ssv', [
      'org.a11y.Status',
      'IsEnabled',
      ['b', true],
    ]);
  } catch {
    // Not fatal: toolkits that expose accessibility by default work without the flag
  }
}

/** Process id that owns the given unique bus name on the AT-SPI bus */
export async function getBusPid(a11y: AtspiTransport, busName: string): Promise<number> {
  return await a11y.call<number>(
    'org.freedesktop.DBus',
    '/org/freedesktop/DBus',
    'org.freedesktop.DBus',
    'GetConnectionUnixProcessID',
    's',
    [busName],
  );
}

class DbusNativeTransport implements AtspiTransport {
  private failure: Error | null = null;
  private readonly inFlight = new Set<(e: Error) => void>();

  constructor(
    private readonly bus: MessageBus,
    private readonly timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    // dbus-native emits connection errors without a default handler, which would crash the Appium server
    bus.connection.on('error', (e: Error) => {
      this.failure = e;
      for (const reject of this.inFlight) {
        reject(e);
      }
    });
  }

  call<T = unknown>(
    dest: string,
    path: string,
    iface: string,
    member: string,
    signature?: string,
    body?: unknown[],
  ): Promise<T> {
    if (this.failure) {
      return Promise.reject(new Error(`The D-Bus connection failed: ${this.failure.message}`));
    }
    return new Promise<T>((resolve, reject) => {
      // Some toolkits never answer a call (seen with Chromium's AT-SPI Cache)
      const timer = setTimeout(() => {
        this.inFlight.delete(fail);
        reject(new Error(`No reply within ${this.timeoutMs}ms to ${iface}.${member} on ${dest}${path}`));
      }, this.timeoutMs);
      const fail = (e: Error) => {
        clearTimeout(timer);
        this.inFlight.delete(fail);
        reject(new Error(`The D-Bus connection failed: ${e.message}`));
      };
      this.inFlight.add(fail);
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- dbus-native only offers callbacks
      this.bus.invoke({destination: dest, path, interface: iface, member, signature, body}, (err, result) => {
        clearTimeout(timer);
        this.inFlight.delete(fail);
        if (err) {
          reject(err);
        } else {
          resolve(result as T);
        }
      });
    });
  }

  close(): void {
    this.bus.connection.end();
  }
}

/** The session bus address: the environment, else the standard per-user socket that systemd creates */
async function resolveSessionBusAddress(): Promise<string | null> {
  if (process.env.DBUS_SESSION_BUS_ADDRESS) {
    return process.env.DBUS_SESSION_BUS_ADDRESS;
  }
  const socket = process.env.XDG_RUNTIME_DIR ? path.join(process.env.XDG_RUNTIME_DIR, 'bus') : null;
  return socket && (await fs.exists(socket)) ? `unix:path=${socket}` : null;
}
