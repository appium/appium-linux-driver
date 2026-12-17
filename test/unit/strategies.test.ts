import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {ELEMENT_PROPERTIES, SUPPORTED_STRATEGIES, buildLazyQuery} from '../../lib/atspi/strategies.js';

describe('strategies', () => {
  it('lists every strategy of the driver', () => {
    assert.deepEqual(
      [...SUPPORTED_STRATEGIES],
      ['xpath', 'id', 'accessibility id', 'name', 'class name', '-linux predicate string', '-linux class chain'],
    );
  });

  it('lets predicates test the attributes of the page source', () => {
    assert.deepEqual(
      [...ELEMENT_PROPERTIES.keys()],
      [
        'role',
        'name',
        'description',
        'accessibility-id',
        'enabled',
        'showing',
        'visible',
        'focused',
        'selected',
        'checked',
        'editable',
        'states',
        'interfaces',
      ],
    );
  });
});

describe('buildLazyQuery', () => {
  it('maps the strategies', () => {
    const predicate = buildLazyQuery('-linux predicate string', "role == 'button'");
    assert.equal(predicate?.includesRoot, true);
    assert.equal(predicate?.steps.length, 1);
    assert.equal(buildLazyQuery('-linux class chain', 'button')?.includesRoot, false);
    assert.equal(buildLazyQuery('xpath', '//a'), null);
    assert.equal(buildLazyQuery('css selector', 'a'), null);
  });

  it('rejects an empty class name instead of matching everything', () => {
    assert.throws(
      () => buildLazyQuery('class name', ''),
      /Invalid 'class name' locator '': the role name must not be empty/,
    );
  });

  it('names the strategy in the errors', () => {
    assert.throws(
      () => buildLazyQuery('-linux predicate string', 'colour == 1'),
      /^InvalidLocatorError: Invalid '-linux predicate string' locator 'colour == 1': Unknown property 'colour'; use one of: .* \(at position 0\)$/,
    );
    assert.throws(
      () => buildLazyQuery('-linux class chain', 'a//b'),
      /^InvalidLocatorError: Invalid '-linux class chain' locator 'a\/\/b': Missing role name \(at position 2\)$/,
    );
  });
});
