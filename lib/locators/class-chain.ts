import {InvalidLocatorError} from './errors.js';
import {combinePredicates, parsePredicate} from './predicate.js';
import type {Predicate, PropertySchema} from './predicate.js';

/** Which nodes a step looks at, relative to each node that the previous step found */
export type StepAxis =
  | 'child'
  | 'descendant'
  | 'parent'
  | 'ancestor'
  | 'following-sibling'
  | 'preceding-sibling'
  | 'sibling';

/** The axis indicators in front of a role name; the same as in the class chain of the Mac2 driver */
const AXIS_INDICATORS: Readonly<Record<string, StepAxis>> = {
  '^': 'ancestor',
  '>': 'following-sibling',
  '<': 'preceding-sibling',
  '~': 'sibling',
};

/** One step of a lazy search: which nodes around the nodes of the previous step it picks */
export interface QueryStep {
  axis: StepAxis;
  /** The role name as the user typed it, or null for any */
  role: string | null;
  predicate: Predicate | null;
  /** 1-based position among all matches of the step (not per context node); negative counts from the end */
  index: number | null;
}

/**
 * Parses a class chain, with the syntax of the class chain of the Mac2 driver: steps separated by `/`, each a role
 * name or `*`, then predicates in backticks (see `parsePredicate`), then at most one 1-based index (`-1` is the last).
 * A `**` step before another one lets that step match at any depth. An axis indicator in front of the role name
 * selects the ancestors (`^`), following siblings (`>`), preceding siblings (`<`) or all siblings (`~`) instead of
 * the children; `..` is the parent (it has no role name and no index).
 *
 * @param text - The class chain
 * @param schema - The properties that its predicates may use
 * @throws {InvalidLocatorError} If the text is not a valid class chain
 */
export function parseClassChain(text: string, schema: PropertySchema): QueryStep[] {
  const steps: QueryStep[] = [];
  let i = 0;
  let deep = false;
  const fail = (message: string, at = i) => new InvalidLocatorError(message, {selector: text, position: at});

  while (i < text.length) {
    if (text.startsWith('**', i)) {
      if (deep) {
        throw fail(`Repeated '**'`);
      }
      deep = true;
      i += 2;
      if (i < text.length) {
        if (text[i] !== '/') {
          throw fail(`Expected '/' after '**'`);
        }
        i++;
      }
      continue;
    }
    const nameEnd = findNameEnd(text, i);
    const {axis, role} = parseStepHead(text.slice(i, nameEnd).trim(), deep, fail);
    const isParent = axis === 'parent';
    i = nameEnd;
    const predicates: Predicate[] = [];
    let index: number | null = null;
    while (text[i] === '[') {
      if (text[i + 1] === '`') {
        const close = text.indexOf('`]', i + 2);
        if (close < 0) {
          throw fail('Unterminated predicate');
        }
        if (index !== null) {
          throw fail('Predicates must come before the index');
        }
        predicates.push(parseNestedPredicate(text, i + 2, close, schema));
        i = close + 2;
      } else {
        const close = text.indexOf(']', i);
        const value = close < 0 ? '' : text.slice(i + 1, close).trim();
        if (!/^-?\d+$/.test(value) || Number(value) === 0 || index !== null || isParent) {
          throw fail(isParent ? `'..' cannot have an index` : `Expected a single non-zero index like [2] or [-1]`);
        }
        index = Number(value);
        i = close + 1;
      }
    }
    steps.push({
      axis,
      role: role === '*' ? null : role,
      predicate: predicates.length > 0 ? combinePredicates(predicates) : null,
      index,
    });
    deep = false;
    if (i < text.length) {
      if (text[i] !== '/') {
        throw fail(`Unexpected '${text[i]}'`);
      }
      i++;
      if (i >= text.length) {
        throw fail(`Trailing '/'`);
      }
    }
  }
  if (deep || steps.length === 0) {
    throw fail('Missing role name', text.length);
  }
  return steps;
}

/** Splits the axis indicator off a step; `deep` is whether `**` came before it */
function parseStepHead(
  head: string,
  deep: boolean,
  fail: (message: string) => InvalidLocatorError,
): {axis: StepAxis; role: string} {
  if (head === '..') {
    if (deep) {
      throw fail(`'**' cannot be followed by an axis`);
    }
    return {axis: 'parent', role: '*'};
  }
  if (head.startsWith('..')) {
    throw fail(`'..' cannot have a role name`);
  }
  const axis = AXIS_INDICATORS[head.charAt(0)];
  const role = (axis ? head.slice(1) : head).trim();
  if (!role) {
    throw fail('Missing role name');
  }
  if (axis && deep) {
    throw fail(`'**' cannot be followed by an axis`);
  }
  return {axis: axis ?? (deep ? 'descendant' : 'child'), role};
}

/** Parses the predicate between the backticks, reporting errors at their place in the whole chain */
function parseNestedPredicate(text: string, from: number, to: number, schema: PropertySchema): Predicate {
  try {
    return parsePredicate(text.slice(from, to), schema);
  } catch (e) {
    throw e instanceof InvalidLocatorError ? e.rebase(text, from) : e;
  }
}

/** @returns Where the role name of the step that starts at `from` ends */
function findNameEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && text[end] !== '/' && text[end] !== '[') {
    end++;
  }
  return end;
}
