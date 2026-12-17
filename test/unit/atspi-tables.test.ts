import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {ROLE_NAMES, getRoleName} from '../../lib/atspi/roles.js';
import {decodeStates} from '../../lib/atspi/states.js';

describe('AT-SPI tables', () => {
  it('names well-known roles', () => {
    assert.equal(getRoleName(43), 'button'); // libatspi's name; Qt sends 'push button' itself
    assert.equal(getRoleName(75), 'application');
    assert.equal(getRoleName(130), 'switch');
  });

  it('keeps unknown roles stable instead of failing', () => {
    assert.equal(getRoleName(9999), 'role-9999');
  });

  it('covers a contiguous range of role ids', () => {
    for (let i = 0; i <= 130; i++) {
      assert.ok(ROLE_NAMES[i], `role ${i} is missing`);
    }
  });

  it('decodes state bitfields across both words', () => {
    // bit 8 = enabled, bit 25 = showing, bit 33 = required (second word)
    const words = [(1 << 8) | (1 << 25), 1 << 1];
    assert.deepEqual(decodeStates(words), ['enabled', 'showing', 'required']);
  });

  it('handles the highest bit of a word without sign trouble', () => {
    assert.deepEqual(decodeStates([(2 ** 31) | 0, 0]).length, 1);
  });

  it('decodes an empty set', () => {
    assert.deepEqual(decodeStates([0, 0]), []);
  });
});
