import {createOrderedLimiter} from './document-order.js';
import type {Limiter} from './document-order.js';
import {getRoleName} from './roles.js';
import {decodeStates} from './states.js';
import {ATSPI, callObject, createRef, getRefBus, getRefKey, isNullRef, unwrapVariant} from './transport.js';
import type {AtspiTransport, ObjectRef} from './transport.js';

const ACCESSIBLE = `${ATSPI}.Accessible`;
const PROPERTIES = 'org.freedesktop.DBus.Properties';

const PROPERTY_NAMES = ['Name', 'Description', 'AccessibleId'] as const;

/** A property of an accessible that a node is read with */
export type PropertyName = (typeof PROPERTY_NAMES)[number];

/** An accessible object with its children, as read from the bus */
export interface NodeInfo {
  ref: ObjectRef;
  role: number;
  roleName: string;
  name: string;
  description: string;
  accessibleId: string;
  states: string[];
  interfaces: string[];
  /** What was read: the other fields are empty. A walk reads everything unless it is told otherwise */
  fields: NodeFields;
  children: NodeInfo[];
}

/** Groups of node data that can be skipped; each costs D-Bus calls per node. The role is always read */
export interface NodeFields {
  /** Properties to read: one `GetAll` call, or a `Get` for each of these where the toolkit refuses it */
  props: readonly PropertyName[];
  /** `GetState` */
  states: boolean;
  /** `GetInterfaces` */
  interfaces: boolean;
  /** Fail for a missing object when no property can be read; for callers that do not read its role anyway */
  verifiesObject?: boolean;
}

/** Everything */
export const ALL_FIELDS: Readonly<NodeFields> = {props: PROPERTY_NAMES, states: true, interfaces: true};

/** Limits and hooks of `walkTree` */
export interface WalkOptions {
  /** Stop descending below this depth (root is 0) */
  maxDepth?: number;
  /** Stop after collecting this many nodes; protects against runaway trees */
  maxNodes?: number;
  /** Which data to read per node; everything by default. Every skipped group saves at least one D-Bus call per node */
  fields?: NodeFields;
  /** Receives non-fatal problems, e.g. a node that vanished during the walk */
  onWarning?: (message: string) => void;
}

/** How many nodes a walk or search reads at most; protects against runaway trees */
export const MAX_NODES = 50_000;
/** Calls in flight at once; an unbounded burst on a big tree outlasts the per-call timeout of the busy app */
export const MAX_CONCURRENT_CALLS = 64;

/**
 * Walks the accessibility tree below `root`.
 *
 * Cache.GetItems is deliberately not used: GTK4 fills it lazily (2 items for a fresh app), Qt returns none and
 * Chromium may never answer. A recursive GetChildren is the only portable read, and issuing all calls of a level
 * concurrently keeps it at roughly 10-20 ms for a few hundred nodes.
 *
 * @param transport - The AT-SPI bus transport
 * @param root - Object to start from
 * @param options - Depth and size limits, warning hook
 * @throws {Error} If the root itself cannot be read
 */
export async function walkTree(
  transport: AtspiTransport,
  root: ObjectRef,
  options: WalkOptions = {},
): Promise<NodeInfo> {
  const {maxDepth = Number.POSITIVE_INFINITY, maxNodes = MAX_NODES, fields = ALL_FIELDS, onWarning} = options;
  const seen = new Set<string>();
  const limited = createOrderedLimiter(MAX_CONCURRENT_CALLS, false)([]);

  const visit = async (ref: ObjectRef, depth: number): Promise<NodeInfo | null> => {
    const key = getRefKey(ref);
    if (seen.has(key) || seen.size >= maxNodes) {
      return null;
    }
    seen.add(key);
    try {
      const [role, details, childRefs] = await Promise.all([
        readRole(transport, ref, limited),
        readDetails(transport, ref, fields, limited),
        depth < maxDepth ? readChildRefs(transport, ref, limited) : Promise.resolve([] as ObjectRef[]),
      ]);
      const children = await Promise.all(childRefs.map((c) => visit(c, depth + 1)));
      return {
        ref,
        role,
        roleName: getRoleName(role),
        ...details,
        fields,
        children: children.filter((c): c is NodeInfo => c !== null),
      };
    } catch (e) {
      if (depth === 0) {
        throw e;
      }
      onWarning?.(`Skipping ${key}: ${(e as Error).message}`);
      return null;
    }
  };

  const tree = await visit(root, 0);
  if (!tree) {
    throw new Error(`Cannot read the accessibility tree of ${getRefKey(root)}`);
  }
  return tree;
}

/** @returns The number of nodes in the subtree, including `node` itself */
export function countNodes(node: NodeInfo): number {
  return 1 + node.children.reduce((sum, c) => sum + countNodes(c), 0);
}

/** What `readDetails` returns: the data of a node apart from its role */
export type NodeDetails = Pick<NodeInfo, 'name' | 'description' | 'accessibleId' | 'states' | 'interfaces'>;

/** @returns The role id of the object */
export async function readRole(
  transport: AtspiTransport,
  ref: ObjectRef,
  limit: Limiter = runDirectly,
): Promise<number> {
  return await limit(async () => await callObject<number>(transport, ref, ACCESSIBLE, 'GetRole'));
}

/**
 * @param fields - The groups of data to read; the others stay empty and cost no call
 * @returns The name, states and so on of the object
 */
export async function readDetails(
  transport: AtspiTransport,
  ref: ObjectRef,
  fields: NodeFields,
  limit: Limiter = runDirectly,
): Promise<NodeDetails> {
  const call = <T>(member: string, iface = ACCESSIBLE, sig?: string, body?: unknown[]) =>
    limit(async () => await callObject<T>(transport, ref, iface, member, sig, body));
  const [states, interfaces, props] = await Promise.all([
    fields.states ? call<number[]>('GetState') : Promise.resolve([] as number[]),
    fields.interfaces ? call<string[]>('GetInterfaces') : Promise.resolve([] as string[]),
    fields.props.length > 0 ? readProperties(transport, ref, fields, limit) : Promise.resolve({}),
  ]);
  return {
    ...parseProps(props),
    states: decodeStates(states),
    interfaces: interfaces.map((i) => i.replace(`${ATSPI}.`, '')),
  };
}

/** @returns The children of the object; references to nothing are left out */
export async function readChildRefs(
  transport: AtspiTransport,
  ref: ObjectRef,
  limit: Limiter = runDirectly,
): Promise<ObjectRef[]> {
  const raw = await limit(async () => await callObject<string[][]>(transport, ref, ACCESSIBLE, 'GetChildren'));
  return raw.map(([bus, path]) => createRef(bus, path)).filter((c) => !isNullRef(c));
}

/** The applications whose accessibles refuse `GetAll`, per transport */
const getAllRefused = new WeakMap<AtspiTransport, Set<string>>();

/** Qt's AT-SPI bridge answers `Get` for single properties but not `GetAll`, so those apps are asked one by one */
async function readProperties(
  transport: AtspiTransport,
  ref: ObjectRef,
  {props: names, verifiesObject}: NodeFields,
  limit: Limiter,
): Promise<unknown> {
  const bus = getRefBus(ref);
  const refused = getAllRefused.get(transport) ?? new Set<string>();
  getAllRefused.set(transport, refused);
  if (!refused.has(bus)) {
    try {
      return await limit(
        async () => await callObject<unknown>(transport, ref, PROPERTIES, 'GetAll', 's', [ACCESSIBLE]),
      );
    } catch (e) {
      if (!isUnknownInterfaceError(e)) {
        throw e;
      }
      refused.add(bus);
    }
  }
  let failures = 0;
  const values = await Promise.all(
    names.map(
      async (name) =>
        await limit(
          async () => await callObject<unknown>(transport, ref, PROPERTIES, 'Get', 'ss', [ACCESSIBLE, name]),
        ).catch(() => {
          failures++;
          return ''; // a property that the toolkit does not have
        }),
    ),
  );
  // Qt answers the same for a missing property and a missing object; `GetRole` fails only for the latter
  if (verifiesObject && failures === names.length) {
    await readRole(transport, ref, limit);
  }
  return Object.fromEntries(names.map((name, i) => [name, values[i]]));
}

function isUnknownInterfaceError(e: unknown): boolean {
  return /UnknownInterface|was not found in object/i.test(
    `${(e as {dbusName?: string})?.dbusName ?? ''} ${(e as Error)?.message ?? ''}`,
  );
}

interface NodeProps {
  name: string;
  description: string;
  accessibleId: string;
}

/**
 * `Properties.GetAll` comes back from dbus-native as a plain object with unwrapped values; an array of
 * `[key, variant]` pairs is accepted too, as older versions and other bus libraries produce it.
 */
function parseProps(raw: unknown): NodeProps {
  const map = new Map<string, unknown>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (Array.isArray(entry)) {
        map.set(String(entry[0]), unwrapVariant(entry[1]));
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      map.set(key, unwrapVariant(value));
    }
  }
  const readString = (key: string): string => {
    const v = map.get(key);
    return typeof v === 'string' ? v : '';
  };
  return {name: readString('Name'), description: readString('Description'), accessibleId: readString('AccessibleId')};
}

const runDirectly: Limiter = async (op) => await op();
