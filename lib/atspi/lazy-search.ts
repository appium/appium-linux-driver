import type {PropertyReader, QueryStep, StepAxis} from '../locators/index.js';
import {comparePaths, createOrderedLimiter} from './document-order.js';
import type {Limiter} from './document-order.js';
import {getRoleName} from './roles.js';
import type {LazyQuery} from './strategies.js';
import {getRefKey} from './transport.js';
import type {AtspiTransport, ObjectRef} from './transport.js';
import {getFieldsForAttributes, isStateOn, matchesRoleName} from './tree.js';
import {MAX_CONCURRENT_CALLS, MAX_NODES, readChildRefs, readDetails, readRole} from './walker.js';
import type {NodeFields} from './walker.js';

/** Where a search starts */
export interface SearchScope {
  root: ObjectRef;
  /** Replaces the children of the root, e.g. to leave out the other windows of an application */
  children?: ObjectRef[];
}

/** Hooks and limits of `searchTree` */
export interface SearchOptions {
  /** Stops reading as soon as the first match in document order is certain; only 1 is supported */
  limit?: 1;
  /** Receives non-fatal problems, e.g. a node that vanished during the search */
  onWarning?: (message: string) => void;
}

/**
 * Finds the nodes that match a query while reading the tree, so that only the data that the query looks at is
 * read, and the branches that cannot match are not entered at all.
 *
 * @param transport - The AT-SPI bus transport
 * @param scope - Where to start; the root itself is not a match, except for queries that include it
 * @param query - What to look for
 * @param options - Early exit and warning hook
 * @returns The matching objects in document order
 * @throws {Error} If the children of the root cannot be read
 */
export async function searchTree(
  transport: AtspiTransport,
  scope: SearchScope,
  query: LazyQuery,
  options: SearchOptions = {},
): Promise<ObjectRef[]> {
  return await new TreeSearch(transport, scope, query, options).run();
}

interface Candidate {
  ref: ObjectRef;
  /** Child indexes from the root; their order is the document order */
  path: number[];
  /** The node that it was reached from, null for the root; what the upward axes follow */
  parent: Candidate | null;
}

/** Thrown inside a search for a read that is not needed anymore because a better match is already known */
class PrunedError extends Error {}

interface SiblingGroup {
  children: Promise<Candidate[]>;
  positions: Map<string, number>;
  boundary?: number;
  complete?: boolean;
}

interface StepState {
  ancestors: Set<Candidate>;
  siblings: Map<Candidate, SiblingGroup>;
}

class TreeSearch {
  private readonly limitAt: (path: number[]) => Limiter;
  private readonly fields = new Map<QueryStep, NodeFields>();
  // Every node is read at most once per search, whichever context node or axis reaches it
  private readonly childCache = new Map<string, Promise<ObjectRef[]>>();
  private readonly roleCache = new Map<string, Promise<string>>();
  private readonly matchCache = new Map<QueryStep, Map<string, Promise<boolean>>>();
  private readonly visited = new Set<string>();
  private isOverBudget = false;
  /** The first match in document order found so far; everything after it is not needed */
  private best: number[] | null = null;
  /** Whether the current step may stop at the first match */
  private stopEarly = false;

  constructor(
    private readonly transport: AtspiTransport,
    private readonly scope: SearchScope,
    private readonly query: LazyQuery,
    private readonly options: SearchOptions,
  ) {
    // A search for the first match reads the earliest branch first, instead of every branch a little
    this.limitAt = createOrderedLimiter(MAX_CONCURRENT_CALLS, options.limit === 1);
    for (const step of query.steps) {
      this.fields.set(step, getFieldsForAttributes(step.predicate?.properties ?? new Set()));
      this.matchCache.set(step, new Map());
    }
  }

  async run(): Promise<ObjectRef[]> {
    const {steps} = this.query;
    let contexts: Candidate[] = [{ref: this.scope.root, path: [], parent: null}];
    for (const [n, step] of steps.entries()) {
      const isFirst = n === 0;
      const isLast = n === steps.length - 1;
      this.stopEarly = this.options.limit === 1 && isLast && canStopEarly(step);
      // The descendants of a nested context node are descendants of the outer one as well
      const starts = step.axis === 'descendant' ? dropNested(contexts) : contexts;
      const state: StepState = {ancestors: new Set(), siblings: new Map()};
      const found = await Promise.all(
        starts.map(async (context) => await this.matchAxis(context, step, isFirst && this.query.includesRoot, state)),
      );
      // The position counts among all matches of the step, in the order of its axis
      contexts = mergeCandidates(applyIndex(pool(found.flat(), step.axis), step.index));
      if (contexts.length === 0) {
        break;
      }
    }
    // A step such as `..` can lead back to the root, which is only a result if the query asks for it
    const results = this.query.includesRoot ? contexts : contexts.filter((c) => c.path.length > 0);
    return results.slice(0, this.options.limit).map((c) => c.ref);
  }

  /** @returns The nodes of the axis that match the step, in the order of the axis: nearest first when it runs backwards */
  private async matchAxis(
    context: Candidate,
    step: QueryStep,
    includeContext: boolean,
    state: StepState,
  ): Promise<Candidate[]> {
    switch (step.axis) {
      case 'child':
        return await this.filterCandidates(await this.listChildren(context), step);
      case 'descendant':
        return await this.matchDescendants(context, step, includeContext);
      case 'parent':
      case 'ancestor': {
        const ancestors: Candidate[] = [];
        // Once two paths meet, the rest of the chain was already visited by the earlier context.
        for (let a = context.parent; a && !state.ancestors.has(a); a = a.parent) {
          state.ancestors.add(a);
          ancestors.push(a);
          if (step.axis === 'parent') {
            break;
          }
        }
        return await this.filterCandidates(ancestors, step);
      }
      default: {
        const {parent} = context;
        if (!parent) {
          return [];
        }
        let group = state.siblings.get(parent);
        if (!group) {
          group = {children: this.listChildren(parent), positions: new Map()};
          state.siblings.set(parent, group);
        }
        const selected = await selectSiblings(group, context, step.axis);
        return await this.filterCandidates(selected, step);
      }
    }
  }

  /** @returns The children of the node; none if it vanished, unless it is the root of the search */
  private async listChildren(node: Candidate): Promise<Candidate[]> {
    try {
      const refs = await this.getChildRefs(node);
      return refs.map((ref, i) => ({ref, path: [...node.path, i], parent: node}));
    } catch (e) {
      this.skip(node, e);
      return [];
    }
  }

  /** Keeps the candidates that match the step, in their order */
  private async filterCandidates(candidates: Candidate[], step: QueryStep): Promise<Candidate[]> {
    const matches = await Promise.all(
      candidates.map(async (candidate) => {
        if (this.isPruned(candidate.path)) {
          return null;
        }
        try {
          return (await this.isMatch(candidate, step)) ? this.keep(candidate) : null;
        } catch (e) {
          this.skip(candidate, e);
          return null;
        }
      }),
    );
    return matches.filter((m): m is Candidate => m !== null);
  }

  private async matchDescendants(context: Candidate, step: QueryStep, includeContext: boolean): Promise<Candidate[]> {
    const seen = new Set<string>();
    const visit = async (node: Candidate, isContext: boolean): Promise<Candidate[]> => {
      const key = getRefKey(node.ref);
      if (seen.has(key) || this.isPruned(node.path) || this.isOutOfBudget(key)) {
        return [];
      }
      seen.add(key);
      try {
        const [matched, childRefs] = await Promise.all([
          !isContext || includeContext ? this.isMatch(node, step) : false,
          this.getChildRefs(node),
        ]);
        if (matched) {
          this.keep(node);
          if (this.stopEarly) {
            return [node]; // its descendants come later in document order
          }
        }
        const below = await Promise.all(
          childRefs.map((ref, i) => visit({ref, path: [...node.path, i], parent: node}, false)),
        );
        return [...(matched ? [node] : []), ...below.flat()];
      } catch (e) {
        this.skip(node, e);
        return [];
      }
    };
    return await visit(context, true);
  }

  private async isMatch(node: Candidate, step: QueryStep): Promise<boolean> {
    const key = getRefKey(node.ref);
    const cache = this.matchCache.get(step) as Map<string, Promise<boolean>>;
    let result = cache.get(key);
    if (!result) {
      result = this.readMatch(node, step);
      cache.set(key, result);
    }
    return await result;
  }

  private async readMatch(node: Candidate, step: QueryStep): Promise<boolean> {
    const {predicate} = step;
    if (!predicate && step.role === null) {
      return true; // nothing to look at
    }
    const canPrune = step.role !== null || Boolean(predicate?.constraints.has('role'));
    let roleName = '';
    if (canPrune) {
      roleName = await this.getRoleName(node);
      if (step.role !== null && !matchesRoleName(roleName, step.role)) {
        return false;
      }
      if (predicate?.constraints.get('role')?.has(roleName) === false) {
        return false; // no need to read anything else
      }
    }
    if (!predicate) {
      return true;
    }
    const fields = this.fields.get(step) as NodeFields;
    // The role that does not prune is read together with the details
    const needsRole = !canPrune && predicate.properties.has('role');
    const [lateRole, details] = await Promise.all([
      needsRole ? this.getRoleName(node) : null,
      fields.props.length > 0 || fields.states || fields.interfaces
        ? readDetails(this.transport, node.ref, fields, this.limitedAt(node.path))
        : NO_DETAILS,
    ]);
    if (lateRole !== null) {
      roleName = lateRole;
    }
    const read: PropertyReader = (property) => {
      switch (property) {
        case 'role':
          return roleName;
        case 'name':
          return details.name;
        case 'description':
          return details.description;
        case 'accessibility-id':
          return details.accessibleId;
        case 'states':
          return details.states;
        case 'interfaces':
          return details.interfaces;
        default:
          return isStateOn(details.states, property);
      }
    };
    return predicate.test(read);
  }

  private async getRoleName(node: Candidate): Promise<string> {
    const key = getRefKey(node.ref);
    let role = this.roleCache.get(key);
    if (!role) {
      role = this.readRoleName(node);
      this.roleCache.set(key, role);
    }
    return await role;
  }

  private async readRoleName(node: Candidate): Promise<string> {
    return getRoleName(await readRole(this.transport, node.ref, this.limitedAt(node.path)));
  }

  private async getChildRefs(node: Candidate): Promise<ObjectRef[]> {
    if (node.path.length === 0 && this.scope.children) {
      return this.scope.children;
    }
    const key = getRefKey(node.ref);
    let children = this.childCache.get(key);
    if (!children) {
      children = readChildRefs(this.transport, node.ref, this.limitedAt(node.path));
      this.childCache.set(key, children);
    }
    return await children;
  }

  /** Counts the nodes that the search reads, to stop a runaway tree the way `walkTree` does */
  private isOutOfBudget(key: string): boolean {
    this.visited.add(key);
    if (this.visited.size <= MAX_NODES) {
      return false;
    }
    if (!this.isOverBudget) {
      this.isOverBudget = true;
      this.options.onWarning?.(`Stopped reading after ${MAX_NODES} nodes; the results may be incomplete`);
    }
    return true;
  }

  /** Runs reads through the limiter, but drops those of the nodes that a better match has made unnecessary */
  private limitedAt(path: number[]): Limiter {
    const limit = this.limitAt(path);
    return async (op) =>
      await limit(async () => {
        if (this.isPruned(path)) {
          throw new PrunedError();
        }
        return await op();
      });
  }

  /** Drops a node that cannot be read; only the root of the search is a failure of the whole search */
  private skip(node: Candidate, error: unknown): void {
    if (error instanceof PrunedError) {
      return;
    }
    if (node.path.length === 0) {
      throw error;
    }
    this.options.onWarning?.(`Skipping ${getRefKey(node.ref)}: ${(error as Error).message}`);
  }

  /** Remembers a match as the best one so far when the search may stop at the first */
  private keep(node: Candidate): Candidate {
    if (this.stopEarly && (!this.best || comparePaths(node.path, this.best) < 0)) {
      this.best = node.path;
    }
    return node;
  }

  private isPruned(path: number[]): boolean {
    return this.best !== null && comparePaths(path, this.best) > 0;
  }
}

/**
 * Visit only the siblings that earlier contexts have not selected, in axis order.
 * A child can occur more than once, so look it up by its first reference as with findIndex.
 */
async function selectSiblings(group: SiblingGroup, context: Candidate, axis: StepAxis): Promise<Candidate[]> {
  const siblings = await group.children;
  if (group.complete) {
    return [];
  }
  if (group.positions.size === 0) {
    for (let i = siblings.length - 1; i >= 0; i--) {
      group.positions.set(getRefKey(siblings[i].ref), i);
    }
  }
  const position = group.positions.get(getRefKey(context.ref));
  if (position === undefined) {
    return [];
  }
  const previous = group.boundary;
  switch (axis) {
    case 'following-sibling':
      group.boundary = Math.min(previous ?? siblings.length, position + 1);
      return siblings.slice(position + 1, previous);
    case 'preceding-sibling':
      group.boundary = Math.max(previous ?? 0, position);
      return siblings.slice(previous ?? 0, position).reverse();
    default:
      // The second context adds just the first context itself. Together they select every sibling.
      if (previous === undefined) {
        group.boundary = position;
        return siblings.filter((_, i) => i !== position);
      }
      group.complete = true;
      return [siblings[previous]];
  }
}

/** Picks the n-th match (1-based, or from the end when negative) */
function applyIndex(matches: Candidate[], index: number | null): Candidate[] {
  if (index === null) {
    return matches;
  }
  const picked = index > 0 ? matches[index - 1] : matches.at(index);
  return picked ? [picked] : [];
}

/**
 * Combines the matches of the context nodes without duplicates: in document order, except on the axes that run
 * backwards, where the matches stay in the order of the axis, one context node after the other
 */
function pool(candidates: Candidate[], axis: StepAxis): Candidate[] {
  const unique = dedupe(candidates);
  const runsBackwards = axis === 'parent' || axis === 'ancestor' || axis === 'preceding-sibling';
  return runsBackwards ? unique : unique.toSorted((a, b) => comparePaths(a.path, b.path));
}

/** Puts matches into document order, without duplicates */
function mergeCandidates(candidates: Candidate[]): Candidate[] {
  return dedupe(candidates).toSorted((a, b) => comparePaths(a.path, b.path));
}

function dedupe(candidates: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return candidates.filter((c) => {
    const key = getRefKey(c.ref);
    return !seen.has(key) && seen.add(key);
  });
}

/** Whether the first match in document order is the first one that the step selects */
function canStopEarly(step: QueryStep): boolean {
  const isForward = ['child', 'descendant', 'following-sibling', 'sibling'].includes(step.axis);
  return isForward && (step.index === null || step.index === 1);
}

/** Leaves out the nodes that lie below another one of the list; the list is in document order */
function dropNested(candidates: Candidate[]): Candidate[] {
  const kept: Candidate[] = [];
  for (const candidate of candidates) {
    const outer = kept.at(-1);
    const isNested =
      outer && outer.path.length < candidate.path.length && outer.path.every((v, i) => candidate.path[i] === v);
    if (!isNested) {
      kept.push(candidate);
    }
  }
  return kept;
}

/** What a node reads as when nothing but its role was asked for */
const NO_DETAILS = {name: '', description: '', accessibleId: '', states: [], interfaces: []};
