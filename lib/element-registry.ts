import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';

import {refKey} from './atspi/transport.js';
import type {ObjectRef} from './atspi/transport.js';

/** Session-scoped mapping between WebDriver element ids and accessible objects */
export class ElementRegistry {
  private readonly byId = new Map<string, ObjectRef>();
  private readonly byRef = new Map<string, string>();

  /**
   * The same accessible object always gets the same element id within a session.
   *
   * @returns The element id
   */
  register(ref: ObjectRef): string {
    const key = refKey(ref);
    let id = this.byRef.get(key);
    if (!id) {
      id = util.uuidV4();
      this.byRef.set(key, id);
      this.byId.set(id, ref);
    }
    return id;
  }

  /**
   * @param id - An element id handed out by `register`
   * @throws {errors.NoSuchElementError} If the id is unknown
   */
  resolve(id: string): ObjectRef {
    const ref = this.byId.get(id);
    if (!ref) {
      throw new errors.NoSuchElementError(`Unknown element id '${id}'`);
    }
    return ref;
  }

  /** Forgets all ids; called when the session ends */
  clear(): void {
    this.byId.clear();
    this.byRef.clear();
  }
}
