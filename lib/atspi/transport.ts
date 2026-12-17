import dbus from 'dbus-native';
import type {MessageBus} from 'dbus-native';

export const ATSPI = 'org.a11y.atspi';
const A11Y_BUS_NAME = 'org.a11y.Bus';
const DEFAULT_CALL_TIMEOUT_MS = 10_000;

/** An accessible object: unique bus name plus object path */
export interface ObjectRef {
  bus: string;
  path: string;
}

export const NULL_PATH = '/org/a11y/atspi/null';
export const REGISTRY_ROOT: ObjectRef = {
  bus: 'org.a11y.atspi.Registry',
  path: '/org/a11y/atspi/accessible/root',
};

export const refKey = (ref: ObjectRef): string => `${ref.bus}${ref.path}`;
export const isNullRef = (ref: ObjectRef): boolean => !ref.bus || ref.path === NULL_PATH;

/** Minimal D-Bus call surface; lets the tree logic run against a fake in unit tests */
export interface AtspiTransport {
  call<T = unknown>(
    dest: string,
    path: string,
    iface: string,
    member: string,
    signature?: string,
    body?: unknown[],
  ): Promise<T>;
  close(): void;
}

class DbusNativeTransport implements AtspiTransport {
  constructor(
    private readonly bus: MessageBus,
    private readonly timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {}

  call<T = unknown>(
    dest: string,
    path: string,
    iface: string,
    member: string,
    signature?: string,
    body?: unknown[],
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // Some toolkits never answer a call (seen with Chromium's AT-SPI Cache)
      const timer = setTimeout(
        () => reject(new Error(`No reply within ${this.timeoutMs}ms to ${iface}.${member} on ${dest}${path}`)),
        this.timeoutMs,
      );
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- dbus-native only offers callbacks
      this.bus.invoke({destination: dest, path, interface: iface, member, signature, body}, (err, result) => {
        clearTimeout(timer);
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
  close(): void;
}

export async function connectAtspi(timeoutMs?: number): Promise<AtspiConnection> {
  if (!process.env.DBUS_SESSION_BUS_ADDRESS) {
    throw new Error(
      'DBUS_SESSION_BUS_ADDRESS is not set. Start Appium inside the desktop session (or under `dbus-run-session`) ' +
        'of the user that owns the apps to automate.',
    );
  }
  const sessionBus = dbus.sessionBus();
  const session = new DbusNativeTransport(sessionBus, timeoutMs);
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
  const a11y = new DbusNativeTransport(
    dbus.createClient({busAddress: address, authMethods: ['EXTERNAL'], direction: 'initiator'}),
    timeoutMs,
  );
  return {a11y, session, close: () => (a11y.close(), session.close())};
}

/**
 * Tells toolkits that an assistive technology is running. Qt and Chromium only expose their accessibility
 * tree when this bus-level flag is set before they start (or while they run, for most toolkits).
 */
export async function enableAccessibility(session: AtspiTransport): Promise<void> {
  await session.call(A11Y_BUS_NAME, '/org/a11y/bus', 'org.freedesktop.DBus.Properties', 'Set', 'ssv', [
    'org.a11y.Status',
    'IsEnabled',
    ['b', true],
  ]);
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
