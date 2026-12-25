import {InvalidLocatorError} from './errors.js';

/** The value of an element property: text, a state, or a list of words */
export type PropertyValue = string | boolean | readonly string[];

/** Looks up a property of the element that is being tested */
export type PropertyReader = (property: string) => PropertyValue;

/** How the values of a property are compared: as text, as TRUE/FALSE, or as a list of words */
export type PropertyKind = 'string' | 'boolean' | 'list';

/** The properties that predicates can test, with their kinds */
export type PropertySchema = ReadonlyMap<string, PropertyKind>;

/** A parsed predicate string */
export interface Predicate {
  /** @returns Whether the element satisfies the predicate */
  test: (read: PropertyReader) => boolean;
  /** The properties that `test` reads */
  properties: ReadonlySet<string>;
  /** The values that a property must have for the predicate to hold; properties not listed can have any */
  constraints: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Parses a predicate string, a subset of the NSPredicate syntax of XCUITest.
 *
 * Properties are the ones of the schema: text ones, TRUE/FALSE ones and lists (which only support `CONTAINS`).
 * Operators: `==`, `!=`, `CONTAINS`, `BEGINSWITH`, `ENDSWITH`, `LIKE`, `MATCHES`, `IN {...}`, each with the
 * `[c]` (case-insensitive) and `[d]` (diacritic-insensitive) modifiers; combined with `AND`, `OR`, `NOT` and parentheses.
 *
 * @param text - The predicate string
 * @param schema - The properties that it may use
 * @throws {InvalidLocatorError} If the text is not a valid predicate
 */
export function parsePredicate(text: string, schema: PropertySchema): Predicate {
  return new PredicateParser(tokenize(text), text, schema).parse();
}

/** @returns A predicate that holds only when all of the given ones do */
export function combinePredicates(predicates: readonly Predicate[]): Predicate {
  return combine('and', predicates);
}

interface Token {
  type: 'word' | 'string' | 'symbol';
  value: string;
  /** Offset in the predicate */
  position: number;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === "'" || ch === '"') {
      const start = i;
      let value = '';
      i++;
      while (i < text.length && text[i] !== ch) {
        if (text[i] === '\\' && i + 1 < text.length) {
          i++;
        }
        value += text[i++];
      }
      if (i >= text.length) {
        throw new InvalidLocatorError(`The string is not closed, expected ${ch}`, {selector: text, position: start});
      }
      i++;
      tokens.push({type: 'string', value, position: start});
    } else if (/\w/.test(ch)) {
      const start = i;
      while (i < text.length && /[\w.-]/.test(text[i])) {
        i++;
      }
      tokens.push({type: 'word', value: text.slice(start, i), position: start});
    } else {
      const two = text.slice(i, i + 2);
      const symbol = ['==', '!=', '<>', '&&', '||'].includes(two) ? two : ch;
      if (!'=!()[]{},&|<>'.includes(symbol[0])) {
        throw new InvalidLocatorError(`Unexpected character '${ch}'`, {selector: text, position: i});
      }
      tokens.push({type: 'symbol', value: symbol, position: i});
      i += symbol.length;
    }
  }
  return tokens;
}

class PredicateParser {
  private position = 0;
  private depth = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly source: string,
    private readonly schema: PropertySchema,
  ) {}

  parse(): Predicate {
    const result = this.parseOr();
    if (this.position < this.tokens.length) {
      throw this.fail(`Unexpected '${this.tokens[this.position].value}'`);
    }
    return result;
  }

  private parseOr(): Predicate {
    const operands = [this.parseAnd()];
    while (this.acceptKeyword('OR', '||')) {
      operands.push(this.parseAnd());
    }
    return operands.length === 1 ? operands[0] : combine('or', operands);
  }

  private parseAnd(): Predicate {
    const operands = [this.parseUnary()];
    while (this.acceptKeyword('AND', '&&')) {
      operands.push(this.parseUnary());
    }
    return operands.length === 1 ? operands[0] : combine('and', operands);
  }

  private parseUnary(): Predicate {
    if (this.acceptKeyword('NOT', '!')) {
      const inner = this.nested(() => this.parseUnary());
      return {test: (r) => !inner.test(r), properties: inner.properties, constraints: NO_CONSTRAINTS};
    }
    if (this.acceptSymbol('(')) {
      const inner = this.nested(() => this.parseOr());
      this.expectSymbol(')');
      return inner;
    }
    return this.parseComparison();
  }

  private nested(parse: () => Predicate): Predicate {
    if (++this.depth > MAX_NESTING) {
      throw this.fail(`Nested more than ${MAX_NESTING} levels deep`, this.tokens[this.position - 1]?.position);
    }
    try {
      return parse();
    } finally {
      this.depth--;
    }
  }

  private parseComparison(): Predicate {
    const propertyToken = this.next('word');
    const property = propertyToken.value;
    const kind = this.schema.get(property);
    if (!kind) {
      throw this.fail(
        `Unknown property '${property}'; use one of: ${[...this.schema.keys()].join(', ')}`,
        propertyToken.position,
      );
    }
    const operatorAt = this.tokens[this.position]?.position;
    const operator = this.parseOperator();
    const modifiers = this.parseModifiers();
    const properties = new Set([property]);
    if (kind === 'boolean') {
      return this.buildBoolean(property, operator, properties, operatorAt);
    }
    if (kind === 'list') {
      if (operator !== 'CONTAINS') {
        throw this.fail(`'${property}' is a list and only supports CONTAINS`, operatorAt);
      }
      const wanted = fold(this.next('string').value, modifiers);
      return {
        test: (r) => (r(property) as readonly string[]).some((v) => fold(v, modifiers) === wanted),
        properties,
        constraints: NO_CONSTRAINTS,
      };
    }
    return this.buildString(operator, modifiers, {property, properties});
  }

  private buildBoolean(property: string, operator: string, properties: Set<string>, operatorAt?: number): Predicate {
    if (operator !== '==' && operator !== '!=') {
      throw this.fail(`'${property}' is a boolean and only supports == and !=`, operatorAt);
    }
    const token = this.next();
    const word = token.value.toLowerCase();
    if (token.type !== 'word' || (word !== 'true' && word !== 'false')) {
      throw this.fail(`'${property}' must be compared with TRUE or FALSE`, token.position);
    }
    const expected = (word === 'true') === (operator === '==');
    return {test: (r) => r(property) === expected, properties, constraints: NO_CONSTRAINTS};
  }

  private buildString(
    operator: string,
    modifiers: string,
    target: {property: string; properties: Set<string>},
  ): Predicate {
    const {property, properties} = target;
    const valueAt = this.tokens[this.position]?.position;
    // A regular expression is not folded: `[c]` is its `i` flag, and folding would change what `\S` or `\P{..}` mean
    const folding = operator === 'MATCHES' ? '' : modifiers;
    const literals =
      operator === 'IN' ? this.parseList().map((v) => fold(v, folding)) : [fold(this.next('string').value, folding)];
    const matches = this.createMatcher(operator, literals, modifiers, valueAt);
    const read = (r: PropertyReader) => fold(r(property) as string, folding);
    // An equality tells the search which values to look for, so that it can skip reading the other properties
    const isEquality = !modifiers && (operator === '==' || operator === 'IN');
    const constraints = isEquality ? new Map([[property, new Set(literals)]]) : NO_CONSTRAINTS;
    return {test: (r) => matches(read(r)), properties, constraints};
  }

  private createMatcher(
    operator: string,
    literals: string[],
    modifiers: string,
    valueAt?: number,
  ): (value: string) => boolean {
    const [first] = literals;
    switch (operator) {
      case '==':
        return (v) => v === first;
      case '!=':
        return (v) => v !== first;
      case 'IN':
        return (v) => literals.includes(v);
      case 'CONTAINS':
        return (v) => v.includes(first);
      case 'BEGINSWITH':
        return (v) => v.startsWith(first);
      case 'ENDSWITH':
        return (v) => v.endsWith(first);
      case 'LIKE': {
        const pattern = Array.from(first);
        return (v) => matchesWildcards(pattern, Array.from(v));
      }
      default: {
        // MATCHES: the whole value must match; the pattern is the user's, so only the `i` flag is derived
        const flags = modifiers.includes('c') ? 'isu' : 'su';
        let regex: RegExp;
        try {
          new RegExp(first, flags); // on its own, so that a stray `)` cannot close the group below
          regex = new RegExp(`^(?:${first})$`, flags);
        } catch (e) {
          throw this.fail(`Invalid regular expression: ${(e as Error).message}`, valueAt);
        }
        return (v) => regex.test(v);
      }
    }
  }

  private parseOperator(): string {
    const token = this.next();
    const value = token.type === 'word' ? token.value.toUpperCase() : token.value;
    if (value === '=' || value === '==') {
      return '==';
    }
    if (value === '!=' || value === '<>') {
      return '!=';
    }
    if (token.type === 'word' && WORD_OPERATORS.has(value)) {
      return value;
    }
    throw this.fail(`Unknown operator '${token.value}'`, token.position);
  }

  /** @returns The modifier letters of `[cd]`, or an empty string */
  private parseModifiers(): string {
    if (!this.acceptSymbol('[')) {
      return '';
    }
    const lettersToken = this.next('word');
    const letters = lettersToken.value.toLowerCase();
    this.expectSymbol(']');
    if (!/^[cd]+$/.test(letters)) {
      throw this.fail(`Unknown modifier '[${lettersToken.value}]'; use [c], [d] or [cd]`, lettersToken.position);
    }
    return letters;
  }

  private parseList(): string[] {
    let close: '}' | ')';
    if (this.acceptSymbol('{')) {
      close = '}';
    } else if (this.acceptSymbol('(')) {
      close = ')';
    } else {
      throw this.fail(`IN expects a list like {'a', 'b'}`);
    }
    const values = [this.next('string').value];
    while (this.acceptSymbol(',')) {
      values.push(this.next('string').value);
    }
    this.expectSymbol(close);
    return values;
  }

  private acceptKeyword(word: string, symbol: string): boolean {
    const token = this.tokens[this.position];
    if (token && ((token.type === 'word' && token.value.toUpperCase() === word) || token.value === symbol)) {
      this.position++;
      return true;
    }
    return false;
  }

  private acceptSymbol(symbol: string): boolean {
    const token = this.tokens[this.position];
    if (token?.type === 'symbol' && token.value === symbol) {
      this.position++;
      return true;
    }
    return false;
  }

  private expectSymbol(symbol: string): void {
    if (!this.acceptSymbol(symbol)) {
      throw this.fail(`Expected '${symbol}'`);
    }
  }

  private next(type?: Token['type']): Token {
    const token = this.tokens[this.position];
    if (!token || (type && token.type !== type)) {
      throw this.fail(token ? `Unexpected '${token.value}'` : 'The predicate ends too early');
    }
    this.position++;
    return token;
  }

  private fail(message: string, position?: number): InvalidLocatorError {
    const at = position ?? this.tokens[this.position]?.position ?? this.source.length;
    return new InvalidLocatorError(message, {selector: this.source, position: at});
  }
}

function combine(kind: 'and' | 'or', operands: readonly Predicate[]): Predicate {
  const properties = new Set(operands.flatMap((o) => [...o.properties]));
  const names = new Set(operands.flatMap((o) => [...o.constraints.keys()]));
  const constraints = new Map<string, ReadonlySet<string>>();
  for (const name of names) {
    const sets = operands.map((o) => o.constraints.get(name));
    if (kind === 'and') {
      // Every operand must hold, so a value must pass all of the operands that restrict the property
      const restricting = sets.filter((v): v is ReadonlySet<string> => Boolean(v));
      constraints.set(
        name,
        restricting.reduce((a, b) => new Set([...a].filter((v) => b.has(v)))),
      );
    } else if (sets.every(Boolean)) {
      // Any operand may hold, so the property is only restricted if every operand restricts it
      constraints.set(name, new Set(sets.flatMap((v) => [...(v as ReadonlySet<string>)])));
    }
  }
  return {
    test: kind === 'and' ? (r) => operands.every((o) => o.test(r)) : (r) => operands.some((o) => o.test(r)),
    properties,
    constraints,
  };
}

/** Applies the `[c]` and `[d]` modifiers: lower case, and no combining marks */
function fold(value: string, modifiers: string): string {
  let result = value;
  if (modifiers.includes('d')) {
    result = result.normalize('NFD').replace(/\p{M}/gu, '');
  }
  return modifiers.includes('c') ? result.toLowerCase() : result;
}

const WORD_OPERATORS = new Set(['CONTAINS', 'BEGINSWITH', 'ENDSWITH', 'LIKE', 'MATCHES', 'IN']);

const NO_CONSTRAINTS: ReadonlyMap<string, ReadonlySet<string>> = new Map();

/** How deeply parentheses and NOT may nest; keeps a hostile selector from exhausting the stack */
const MAX_NESTING = 50;

/** Matches `*` (any run) and `?` (any one character) against the whole value, in time proportional to both lengths */
function matchesWildcards(pattern: readonly string[], value: readonly string[]): boolean {
  let p = 0;
  let v = 0;
  let starAt = -1;
  let resumeAt = 0;
  while (v < value.length) {
    if (p < pattern.length && pattern[p] === '*') {
      starAt = p++;
      resumeAt = v;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === value[v])) {
      p++;
      v++;
    } else if (starAt >= 0) {
      p = starAt + 1;
      v = ++resumeAt;
    } else {
      return false;
    }
  }
  return pattern.slice(p).every((c) => c === '*');
}
