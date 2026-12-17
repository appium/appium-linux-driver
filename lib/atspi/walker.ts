import {getRoleName} from './roles.js';
import {decodeStates} from './states.js';
import {ATSPI, isNullRef, getRefKey, unwrapVariant} from './transport.js';
import type {AtspiTransport, ObjectRef} from './transport.js';

const ACCESSIBLE = `${ATSPI}.Accessible`;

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
  /** Name, description and accessible id: one `GetAll` call */
  props: boolean;
  /** `GetState` */
  states: boolean;
  /** `GetInterfaces` */
  interfaces: boolean;
}

/** Everything */
export const ALL_FIELDS: Readonly<NodeFields> = {props: true, states: true, interfaces: true};

/** Limits and hooks of `walkTree` */
export interface WalkOptions {
  /** Stop descending below this depth (root is 0) */
  maxDepth?: number;
  /** Stop after collecting this many nodes; protects against runaway trees */
  maxNodes?: number;
  /** Which data to read per node; everything by default. Every skipped group saves one D-Bus call per node */
  fields?: NodeFields;
  /** Receives non-fatal problems, e.g. a node that vanished during the walk */
  onWarning?: (message: string) => void;
}

const DEFAULT_MAX_NODES = 50_000;
/** Calls in flight at once; an unbounded burst on a big tree outlasts the per-call timeout of the busy app */
const MAX_CONCURRENT_CALLS = 64;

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
  const {maxDepth = Number.POSITIVE_INFINITY, maxNodes = DEFAULT_MAX_NODES, fields = ALL_FIELDS, onWarning} = options;
  const seen = new Set<string>();
  const limited = createLimiter(MAX_CONCURRENT_CALLS);

  const visit = async (ref: ObjectRef, depth: number): Promise<NodeInfo | null> => {
    const key = getRefKey(ref);
    if (seen.has(key) || seen.size >= maxNodes) {
      return null;
    }
    seen.add(key);
    const call = <T>(member: string, iface = ACCESSIBLE, sig?: string, body?: unknown[]) =>
      limited(async () => await transport.call<T>(ref.bus, ref.path, iface, member, sig, body));
    try {
      const [role, states, interfaces, props, childRefs] = await Promise.all([
        call<number>('GetRole'),
        fields.states ? call<number[]>('GetState') : Promise.resolve([] as number[]),
        fields.interfaces ? call<string[]>('GetInterfaces') : Promise.resolve([] as string[]),
        fields.props
          ? call<unknown>('GetAll', 'org.freedesktop.DBus.Properties', 's', [ACCESSIBLE])
          : Promise.resolve({}),
        depth < maxDepth ? call<string[][]>('GetChildren') : Promise.resolve([] as string[][]),
      ]);
      const children = await Promise.all(
        childRefs
          .map(([bus, path]): ObjectRef => ({bus, path}))
          .filter((c) => !isNullRef(c))
          .map((c) => visit(c, depth + 1)),
      );
      return {
        ref,
        role,
        roleName: getRoleName(role),
        ...parseProps(props),
        states: decodeStates(states),
        interfaces: interfaces.map((i) => i.replace(`${ATSPI}.`, '')),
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

/** Limits how many of the wrapped async operations run at the same time */
function createLimiter(limit: number): <T>(op: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(op: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve)); // the finishing call hands its slot over
    } else {
      active++;
    }
    try {
      return await op();
    } finally {
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        active--;
      }
    }
  };
}
