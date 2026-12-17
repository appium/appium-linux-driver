import {roleName} from './roles.js';
import {decodeStates} from './states.js';
import {ATSPI, isNullRef, refKey, unwrapVariant} from './transport.js';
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
  children: NodeInfo[];
}

/** Limits and hooks of `walkTree` */
export interface WalkOptions {
  /** Stop descending below this depth (root is 0) */
  maxDepth?: number;
  /** Stop after collecting this many nodes; protects against runaway trees */
  maxNodes?: number;
  /** Receives non-fatal problems, e.g. a node that vanished during the walk */
  onWarning?: (message: string) => void;
}

const DEFAULT_MAX_NODES = 50_000;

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
  const {maxDepth = Number.POSITIVE_INFINITY, maxNodes = DEFAULT_MAX_NODES, onWarning} = options;
  const seen = new Set<string>();

  const visit = async (ref: ObjectRef, depth: number): Promise<NodeInfo | null> => {
    const key = refKey(ref);
    if (seen.has(key) || seen.size >= maxNodes) {
      return null;
    }
    seen.add(key);
    const call = <T>(member: string, iface = ACCESSIBLE, sig?: string, body?: unknown[]) =>
      transport.call<T>(ref.bus, ref.path, iface, member, sig, body);
    try {
      const [role, states, interfaces, props, childRefs] = await Promise.all([
        call<number>('GetRole'),
        call<number[]>('GetState'),
        call<string[]>('GetInterfaces'),
        call<unknown>('GetAll', 'org.freedesktop.DBus.Properties', 's', [ACCESSIBLE]),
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
        roleName: roleName(role),
        ...parseProps(props),
        states: decodeStates(states),
        interfaces: interfaces.map((i) => i.replace(`${ATSPI}.`, '')),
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
    throw new Error(`Cannot read the accessibility tree of ${refKey(root)}`);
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
  const str = (key: string): string => {
    const v = map.get(key);
    return typeof v === 'string' ? v : '';
  };
  return {name: str('Name'), description: str('Description'), accessibleId: str('AccessibleId')};
}
