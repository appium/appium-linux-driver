import type {PropertyReader, QueryStep, StepAxis} from '../locators/index.js';
import {getRoleName} from './roles.js';
import type {LazyQuery} from './strategies.js';
import {getRefKey} from './transport.js';
import type {AtspiTransport, ObjectRef} from './transport.js';
import {getFieldsForAttributes, isStateOn, matchesRoleName} from './tree.js';
import {createLimiter, readChildRefs, readDetails, readRole} from './walker.js';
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

/** What a node reads as when nothing but its role was asked for */
const NO_DETAILS = {name: '', description: '', accessibleId: '', states: [], interfaces: []};

/** Calls in flight at once; see `walkTree` */
const MAX_CONCURRENT_CALLS = 64;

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

class TreeSearch {
  private readonly limited = createLimiter(MAX_CONCURRENT_CALLS);
  private readonly fields = new Map<QueryStep, NodeFields>();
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
    for (const step of query.steps) {
      this.fields.set(step, getFieldsForAttributes(step.predicate?.properties ?? new Set()));
    }
  }

  async run(): Promise<ObjectRef[]> {
    const {steps} = this.query;
    let contexts: Candidate[] = [{ref: this.scope.root, path: [], parent: null}];
    for (const [n, step] of steps.entries()) {
      const isFirst = n === 0;
      this.stopEarly = this.options.limit === 1 && n === steps.length - 1 && step.index === null;
      const found = await Promise.all(
        contexts.map(async (context) => await this.matchAxis(context, step, isFirst && this.query.includesRoot)),
      );
      // The position counts among all matches of the step, in the order of its axis
      contexts = mergeCandidates(applyIndex(pool(found.flat(), step.axis), step.index));
      if (contexts.length === 0) {
        break;
      }
    }
    return contexts.slice(0, this.options.limit).map((c) => c.ref);
  }

  /** @returns The nodes of the axis that match the step, in the order of the axis: nearest first when it runs backwards */
  private async matchAxis(context: Candidate, step: QueryStep, includeContext: boolean): Promise<Candidate[]> {
    switch (step.axis) {
      case 'child':
        return await this.filterCandidates(await this.listChildren(context), step);
      case 'descendant':
        return await this.matchDescendants(context, step, includeContext);
      case 'parent':
        return await this.filterCandidates(context.parent ? [context.parent] : [], step);
      case 'ancestor': {
        const ancestors: Candidate[] = [];
        for (let a = context.parent; a; a = a.parent) {
          ancestors.push(a);
        }
        return await this.filterCandidates(ancestors, step);
      }
      default: {
        const siblings = context.parent ? await this.listChildren(context.parent) : [];
        const position = context.path.at(-1) ?? 0;
        const ahead = siblings.slice(position + 1);
        const behind = siblings.slice(0, position);
        const wanted =
          step.axis === 'following-sibling'
            ? ahead
            : step.axis === 'preceding-sibling'
              ? behind.reverse()
              : [...behind, ...ahead];
        return await this.filterCandidates(wanted, step);
      }
    }
  }

  private async listChildren(node: Candidate): Promise<Candidate[]> {
    const refs = await this.getChildRefs(node);
    return refs.map((ref, i) => ({ref, path: [...node.path, i], parent: node}));
  }

  /** Keeps the candidates that match the step, in their order */
  private async filterCandidates(candidates: Candidate[], step: QueryStep): Promise<Candidate[]> {
    const matches = await Promise.all(
      candidates.map(async (candidate) => {
        if (this.isPruned(candidate.path)) {
          return null;
        }
        try {
          return (await this.isMatch(candidate.ref, step)) ? this.keep(candidate) : null;
        } catch (e) {
          this.options.onWarning?.(`Skipping ${getRefKey(candidate.ref)}: ${(e as Error).message}`);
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
      if (seen.has(key) || this.isPruned(node.path)) {
        return [];
      }
      seen.add(key);
      try {
        const [matched, childRefs] = await Promise.all([
          !isContext || includeContext ? this.isMatch(node.ref, step) : false,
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
        if (isContext) {
          throw e;
        }
        this.options.onWarning?.(`Skipping ${key}: ${(e as Error).message}`);
        return [];
      }
    };
    return await visit(context, true);
  }

  private async isMatch(ref: ObjectRef, step: QueryStep): Promise<boolean> {
    const roleName = getRoleName(await readRole(this.transport, ref, this.limited));
    if (step.role && !matchesRoleName(roleName, step.role)) {
      return false;
    }
    const {predicate} = step;
    if (!predicate) {
      return true;
    }
    if (predicate.constraints.get('role')?.has(roleName) === false) {
      return false; // no need to read anything else
    }
    const fields = this.fields.get(step) as NodeFields;
    const details =
      fields.props || fields.states || fields.interfaces
        ? await readDetails(this.transport, ref, fields, this.limited)
        : NO_DETAILS;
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

  private async getChildRefs(node: Candidate): Promise<ObjectRef[]> {
    if (node.path.length === 0 && this.scope.children) {
      return this.scope.children;
    }
    return await readChildRefs(this.transport, node.ref, this.limited);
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

/** @returns A negative number if `a` comes before `b` in document order; an ancestor comes before its descendants */
function comparePaths(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return a.length - b.length;
}
