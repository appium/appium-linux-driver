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
  return new ChainParser(text, schema).parse();
}

class ChainParser {
  private position = 0;
  /** Whether `**` came right before the step that is parsed next */
  private deep = false;
  private readonly steps: QueryStep[] = [];

  constructor(
    private readonly text: string,
    private readonly schema: PropertySchema,
  ) {}

  parse(): QueryStep[] {
    while (this.position < this.text.length) {
      if (this.text.startsWith('**', this.position)) {
        this.parseDeepMarker();
      } else {
        this.steps.push(this.parseStep());
        this.deep = false;
        this.parseSeparator();
      }
    }
    if (this.deep || this.steps.length === 0) {
      throw this.fail('Missing role name', this.text.length);
    }
    return this.steps;
  }

  private parseDeepMarker(): void {
    if (this.deep) {
      throw this.fail(`Repeated '**'`);
    }
    this.deep = true;
    this.position += 2;
    if (this.position < this.text.length) {
      if (this.text[this.position] !== '/') {
        throw this.fail(`Expected '/' after '**'`);
      }
      this.position++;
    }
  }

  private parseStep(): QueryStep {
    const nameEnd = findNameEnd(this.text, this.position);
    const {axis, role} = parseStepHead(this.text.slice(this.position, nameEnd).trim(), this.deep, (m) => this.fail(m));
    this.position = nameEnd;
    const predicates: Predicate[] = [];
    let index: number | null = null;
    while (this.text[this.position] === '[') {
      if (this.text[this.position + 1] === '`') {
        predicates.push(this.parsePredicateBracket(index !== null));
      } else {
        index = this.parseIndexBracket(axis === 'parent', index);
      }
    }
    return {
      axis,
      role: role === '*' ? null : role,
      predicate: predicates.length > 0 ? combinePredicates(predicates) : null,
      index,
    };
  }

  /** Parses `[`predicate`]`, in which a doubled backtick stands for one backtick, as in the Mac2 driver */
  private parsePredicateBracket(hasIndex: boolean): Predicate {
    const from = this.position + 2;
    const close = this.findPredicateEnd();
    if (close < 0) {
      throw this.fail('Unterminated predicate');
    }
    if (hasIndex) {
      throw this.fail('Predicates must come before the index');
    }
    const source = this.text.slice(from, close).replaceAll('``', '`');
    this.position = close + 2;
    try {
      return parsePredicate(source, this.schema);
    } catch (e) {
      throw e instanceof InvalidLocatorError ? e.rebase(this.text, from) : e;
    }
  }

  private parseIndexBracket(isParent: boolean, previous: number | null): number {
    if (this.text[this.position + 1] === '$') {
      throw this.fail(`The containing predicate '[$...$]' is not supported`);
    }
    const close = this.text.indexOf(']', this.position);
    const value = close < 0 ? '' : this.text.slice(this.position + 1, close).trim();
    if (!/^-?\d+$/.test(value) || Number(value) === 0 || previous !== null || isParent) {
      throw this.fail(isParent ? `'..' cannot have an index` : `Expected a single non-zero index like [2] or [-1]`);
    }
    this.position = close + 1;
    return Number(value);
  }

  private parseSeparator(): void {
    if (this.position >= this.text.length) {
      return;
    }
    if (this.text[this.position] !== '/') {
      throw this.fail(`Unexpected '${this.text[this.position]}'`);
    }
    this.position++;
    if (this.position >= this.text.length) {
      throw this.fail(`Trailing '/'`);
    }
  }

  /** @returns Where the closing backtick of the predicate at the position is, or -1; `` is an escaped backtick */
  private findPredicateEnd(): number {
    for (let i = this.position + 2; i < this.text.length; i++) {
      if (this.text[i] === '`') {
        if (this.text[i + 1] === '`') {
          i++;
        } else if (this.text[i + 1] === ']') {
          return i;
        }
      }
    }
    return -1;
  }

  private fail(message: string, at = this.position): InvalidLocatorError {
    return new InvalidLocatorError(message, {selector: this.text, position: at});
  }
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

/** @returns Where the role name of the step that starts at `from` ends */
function findNameEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && text[end] !== '/' && text[end] !== '[') {
    end++;
  }
  return end;
}

/** The axis indicators in front of a role name; the same as in the class chain of the Mac2 driver */
const AXIS_INDICATORS: Readonly<Record<string, StepAxis>> = {
  '^': 'ancestor',
  '>': 'following-sibling',
  '<': 'preceding-sibling',
  '~': 'sibling',
};
