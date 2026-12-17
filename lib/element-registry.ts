import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';

import {refKey} from './atspi/transport.js';
import type {ObjectRef} from './atspi/transport.js';

/** Session-scoped mapping between WebDriver element ids and accessible objects */
export class ElementRegistry {
  private readonly byId = new Map<string, ObjectRef>();
  private readonly byRef = new Map<string, string>();

  /** The same accessible object always gets the same element id within a session */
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

  resolve(id: string): ObjectRef {
    const ref = this.byId.get(id);
    if (!ref) {
      throw new errors.NoSuchElementError(`Unknown element id '${id}'`);
    }
    return ref;
  }

  clear(): void {
    this.byId.clear();
    this.byRef.clear();
  }
}
