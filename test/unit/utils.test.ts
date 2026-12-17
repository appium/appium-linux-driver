import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';

import {getModuleRoot, isSameOrDescendant} from '../../lib/utils/index.js';

describe('utils', () => {
  it('finds the module root', () => {
    assert.ok(existsSync(path.join(getModuleRoot(), 'package.json')));
  });

  it("recognises a process as its own and its parent's descendant", {skip: process.platform !== 'linux'}, async () => {
    assert.equal(await isSameOrDescendant(process.pid, process.pid), true);
    assert.equal(await isSameOrDescendant(process.pid, process.ppid), true);
    assert.equal(await isSameOrDescendant(process.ppid, process.pid), false);
  });

  it('gives up on unreadable processes', async () => {
    assert.equal(await isSameOrDescendant(2 ** 30, 12345), false);
  });
});
