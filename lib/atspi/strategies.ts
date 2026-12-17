import {InvalidLocatorError, parseClassChain, parsePredicate} from '../locators/index.js';
import type {PropertyKind, PropertySchema, QueryStep} from '../locators/index.js';
import {BOOLEAN_STATES} from './tree.js';

/** The properties of an element that predicates can test; they are the attributes of the page source */
export const ELEMENT_PROPERTIES: PropertySchema = new Map<string, PropertyKind>([
  ['role', 'string'],
  ['name', 'string'],
  ['description', 'string'],
  ['accessibility-id', 'string'],
  ...BOOLEAN_STATES.map((state): [string, PropertyKind] => [state, 'boolean']),
  ['states', 'list'],
  ['interfaces', 'list'],
]);

/** Strategies that are matched while the tree is read, without building the whole tree first */
const LAZY_STRATEGIES = [
  'id',
  'accessibility id',
  'name',
  'class name',
  '-linux predicate string',
  '-linux class chain',
] as const;

/** Every locator strategy of the driver: XPath works on the whole tree, the others on what they read */
export const SUPPORTED_STRATEGIES = ['xpath', ...LAZY_STRATEGIES] as const;

/** A lookup that is evaluated step by step against the tree */
export interface LazyQuery {
  steps: QueryStep[];
  /** Whether the node that the search starts from can be a match itself, as with `//*` in XPath */
  includesRoot: boolean;
}

/**
 * @param strategy - Locator strategy
 * @param selector - Locator value
 * @returns The query, or null if the strategy is not a lazy one
 * @throws {InvalidLocatorError} If the selector is malformed
 */
export function buildLazyQuery(strategy: string, selector: string): LazyQuery | null {
  try {
    return createLazyQuery(strategy, selector);
  } catch (e) {
    throw e instanceof InvalidLocatorError ? e.withStrategy(strategy) : e;
  }
}

function createLazyQuery(strategy: string, selector: string): LazyQuery | null {
  const literal = quotePredicateLiteral(selector);
  switch (strategy) {
    case 'id':
      return buildPredicateQuery(`accessibility-id == ${literal}`);
    case 'accessibility id':
      // The name stands in for an id that the element does not have
      return buildPredicateQuery(`accessibility-id == ${literal} OR (accessibility-id == '' AND name == ${literal})`);
    case 'name':
      return buildPredicateQuery(`name == ${literal}`);
    case 'class name':
      if (!selector) {
        throw new InvalidLocatorError('the role name must not be empty', {selector, position: 0});
      }
      return {steps: [{axis: 'descendant', role: selector, predicate: null, index: null}], includesRoot: true};
    case '-linux predicate string':
      return buildPredicateQuery(selector);
    case '-linux class chain':
      return {steps: parseClassChain(selector, ELEMENT_PROPERTIES), includesRoot: false};
    default:
      return null;
  }
}

function buildPredicateQuery(predicate: string): LazyQuery {
  return {
    steps: [{axis: 'descendant', role: null, predicate: parsePredicate(predicate, ELEMENT_PROPERTIES), index: null}],
    includesRoot: true,
  };
}

function quotePredicateLiteral(value: string): string {
  return `'${value.replace(/[\\']/g, '\\$&')}'`;
}
