import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';
import {LRUCache} from 'lru-cache';

import {getRefKey} from './atspi/index.js';
import type {ObjectRef} from './atspi/index.js';

/** Upper bound of remembered elements; the least recently used ones are forgotten first */
export const MAX_REGISTERED_ELEMENTS = 10_000;

/** Name of the session setting that holds the policy */
export const ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING = 'elementsCacheOverflowPolicy';

/** What a find does when it has more matches than the registry holds: fail, or return the first ones that fit */
export type ElementsCacheOverflowPolicy = 'throw' | 'truncate';

export const ELEMENTS_CACHE_OVERFLOW_POLICIES: readonly ElementsCacheOverflowPolicy[] = ['throw', 'truncate'];
export const DEFAULT_ELEMENTS_CACHE_OVERFLOW_POLICY: ElementsCacheOverflowPolicy = 'throw';

/** Session-scoped, size-limited mapping between WebDriver element ids and accessible objects */
export class ElementRegistry {
  /** How many elements are remembered before the least recently used ones are evicted */
  readonly maxSize: number;
  private readonly byId: LRUCache<string, ObjectRef>;
  // Reverse index; `byId`'s dispose hook removes its entries, so it never outgrows `byId`
  private readonly byRef = new Map<string, string>();

  /** @param maxSize - How many elements to remember before the least recently used ones are evicted */
  constructor(maxSize: number = MAX_REGISTERED_ELEMENTS) {
    this.maxSize = maxSize;
    this.byId = new LRUCache<string, ObjectRef>({
      max: maxSize,
      // Keeps the reverse index in step with every removal: eviction, clear and overwrite
      dispose: (ref) => this.byRef.delete(getRefKey(ref)),
    });
  }

  /**
   * The same accessible object gets the same element id for as long as it stays registered.
   *
   * @returns The element id
   */
  register(ref: ObjectRef): string {
    const key = getRefKey(ref);
    const known = this.byRef.get(key);
    if (known && this.byId.has(known)) {
      this.byId.get(known); // marks it as recently used
      return known;
    }
    const id = util.uuidV4();
    this.byRef.set(key, id);
    this.byId.set(id, ref);
    return id;
  }

  /**
   * Registers a batch so that its first elements are evicted last: they are the most likely to be used.
   *
   * @returns The element ids, in the order of `refs`
   */
  registerAll(refs: ObjectRef[]): string[] {
    const ids: string[] = Array.from({length: refs.length});
    for (let i = refs.length - 1; i >= 0; i--) {
      ids[i] = this.register(refs[i]);
    }
    return ids;
  }

  /**
   * Matches beyond `maxSize` would evict the ids of the first ones before they are returned.
   *
   * @param refs - All matches of a lookup
   * @param policy - What to do if they do not fit
   * @returns The matches that fit, and whether some were left out
   * @throws {errors.InvalidArgumentError} If they do not fit and the policy is `throw`
   */
  limitMatches(refs: ObjectRef[], policy: ElementsCacheOverflowPolicy): {refs: ObjectRef[]; truncated: boolean} {
    if (refs.length <= this.maxSize) {
      return {refs, truncated: false};
    }
    if (policy === 'truncate') {
      return {refs: refs.slice(0, this.maxSize), truncated: true};
    }
    throw new errors.InvalidArgumentError(
      `${refs.length} elements match, but only ${this.maxSize} can be remembered. Narrow the locator, or set ` +
        `'${ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING}' to 'truncate' to get the first ${this.maxSize}`,
    );
  }

  /**
   * @param id - An element id handed out by `register`
   * @throws {errors.NoSuchElementError} If the id is unknown or its element was evicted
   */
  resolve(id: string): ObjectRef {
    const ref = this.byId.get(id);
    if (!ref) {
      throw new errors.NoSuchElementError(`Unknown or expired element id '${id}'`);
    }
    return ref;
  }

  /** Forgets all ids; called when the session ends */
  clear(): void {
    this.byId.clear();
    this.byRef.clear();
  }
}
