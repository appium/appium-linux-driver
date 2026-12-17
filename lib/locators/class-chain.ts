import {combinePredicates, parsePredicate} from './predicate.js';
import type {Predicate} from './predicate.js';

/** One step of a lazy search: which nodes below the nodes of the previous step it picks */
export interface QueryStep {
  /** Any depth below the context node instead of its direct children */
  deep: boolean;
  /** The role name as the user typed it, or null for any */
  role: string | null;
  predicate: Predicate | null;
  /** 1-based position among the matches of one context node; negative counts from the end */
  index: number | null;
}

/**
 * Parses a class chain such as `frame/panel[`name == "Main"`][2]/button`: steps separated by `/`, each a role name
 * or `*`, then predicates in backticks (see `parsePredicate`), then at most one 1-based index (`-1` is the last).
 * A `**` step before another one lets that step match at any depth, e.g. `**` + `/button`.
 *
 * @param text - The class chain
 * @throws {Error} If the text is not a valid class chain
 */
export function parseClassChain(text: string): QueryStep[] {
  const steps: QueryStep[] = [];
  let i = 0;
  let deep = false;
  const fail = (message: string) => new Error(`${message} in class chain '${text}'`);

  while (i < text.length) {
    if (text.startsWith('**', i)) {
      if (deep) {
        throw fail(`Repeated '**'`);
      }
      deep = true;
      i += 2;
      if (i < text.length && text[i] !== '/') {
        throw fail(`Expected '/' after '**'`);
      }
      i++;
      continue;
    }
    const nameEnd = findNameEnd(text, i);
    const role = text.slice(i, nameEnd).trim();
    if (!role) {
      throw fail('Missing role name');
    }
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
        predicates.push(parsePredicate(text.slice(i + 2, close)));
        i = close + 2;
      } else {
        const close = text.indexOf(']', i);
        const value = close < 0 ? '' : text.slice(i + 1, close).trim();
        if (!/^-?\d+$/.test(value) || Number(value) === 0 || index !== null) {
          throw fail(`Expected a single non-zero index like [2] or [-1]`);
        }
        index = Number(value);
        i = close + 1;
      }
    }
    steps.push({
      deep,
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
    throw fail('Missing role name');
  }
  return steps;
}

/** @returns Where the role name of the step that starts at `from` ends */
function findNameEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && text[end] !== '/' && text[end] !== '[') {
    end++;
  }
  return end;
}
