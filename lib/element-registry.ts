import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';
import {LRUCache} from 'lru-cache';

import {getRefKey} from './atspi/index.js';
import type {ObjectRef} from './atspi/index.js';

/** Upper bound of remembered elements; the least recently used ones are forgotten first */
export const MAX_REGISTERED_ELEMENTS = 10_000;

/** Session-scoped, size-limited mapping between WebDriver element ids and accessible objects */
export class ElementRegistry {
  private readonly byId: LRUCache<string, ObjectRef>;
  // Reverse index; `byId`'s dispose hook removes its entries, so it never outgrows `byId`
  private readonly byRef = new Map<string, string>();

  /** @param maxSize - How many elements to remember before the least recently used ones are evicted */
  constructor(maxSize: number = MAX_REGISTERED_ELEMENTS) {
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
