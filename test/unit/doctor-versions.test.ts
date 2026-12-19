import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  isSameOrNewer,
  parseGnomeShellVersion,
  parseKWinVersion,
  parseShellVersions,
} from '../../lib/doctor/versions.js';

describe('versions', () => {
  it('reads the versions that the compositors print', () => {
    assert.equal(parseGnomeShellVersion('GNOME Shell 50.1'), 50);
    assert.equal(parseGnomeShellVersion('something else'), null);
    assert.deepEqual(parseKWinVersion('kwin 6.5.2'), [6, 5, 2]);
    assert.deepEqual(parseKWinVersion('kwin 6.6'), [6, 6, 0]);
    assert.equal(parseKWinVersion(null), null);
    assert.deepEqual(parseShellVersions('{"shell-version": ["50", "51"]}'), [50, 51]);
    assert.equal(parseShellVersions('not json'), null);
    assert.equal(parseShellVersions(null), null);
  });

  it('compares versions part by part, and the same version is not older', () => {
    assert.equal(isSameOrNewer([6, 5, 90], [6, 5, 90]), true);
    assert.equal(isSameOrNewer([6, 5, 89], [6, 5, 90]), false);
    assert.equal(isSameOrNewer([6, 6, 0], [6, 5, 90]), true);
    assert.equal(isSameOrNewer([7, 0, 0], [6, 5, 90]), true);
  });
});
