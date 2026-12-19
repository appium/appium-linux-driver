import assert from 'node:assert/strict';
import path from 'node:path';
import {describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';

import {getModuleRoot} from '../../lib/utils/index.js';

interface Matrix {
  parsePolicy(output: string): Record<string, string | null>;
  getRelease(desktop: 'gnome' | 'kde', version: string): number;
  pickPreviousTag(releases: Record<string, number | null>): string;
  buildMatrix(
    previous: {gnome: string; kde: string},
    hasDevel?: {gnome: boolean; kde: boolean},
  ): Array<Record<string, unknown>>;
}

const SCRIPT = path.join(getModuleRoot(), '.github', 'scripts', 'test-matrix.mjs');
const {parsePolicy, getRelease, pickPreviousTag, buildMatrix} = (await import(pathToFileURL(SCRIPT).href)) as Matrix;

const POLICY = `gnome-shell:
  Installed: (none)
  Candidate: 51.0-0ubuntu1
  Version table:
     51.0-0ubuntu1 500
kwin-wayland:
  Installed: (none)
  Candidate: 4:6.7.0-0ubuntu1
  Version table:
unknown-package:
  Installed: (none)
  Candidate: (none)
`;

describe('test-matrix', () => {
  it('reads the candidate of each package', () => {
    assert.deepEqual(parsePolicy(POLICY), {
      'gnome-shell': '51.0-0ubuntu1',
      'kwin-wayland': '4:6.7.0-0ubuntu1',
      'unknown-package': null,
    });
  });

  it('turns a version into a release that can be compared', () => {
    assert.equal(getRelease('gnome', '50.1-0ubuntu1.5'), 50);
    assert.equal(getRelease('kde', '4:6.6.6-0ubuntu1'), 606);
    assert.ok(getRelease('kde', '4:6.10.0-0ubuntu1') > getRelease('kde', '4:6.9.5-0ubuntu1'));
  });

  it('reads the release of a pre-release version', () => {
    assert.equal(getRelease('gnome', '51~beta-0ubuntu1'), 51);
    assert.equal(getRelease('gnome', '51~alpha-0ubuntu4'), 51);
    assert.equal(getRelease('kde', '4:6.6.90-0ubuntu1'), 607);
    assert.equal(getRelease('kde', '4:6.6.5-0ubuntu1'), 606);
  });

  describe('pickPreviousTag', () => {
    it('takes the newest release that is older than the development one', () => {
      assert.equal(pickPreviousTag({devel: 52, rolling: 51, latest: 50}), 'rolling');
    });

    it('skips a release that has the development version, and takes the LTS', () => {
      assert.equal(pickPreviousTag({devel: 51, rolling: 51, latest: 50}), 'latest');
    });

    it('prefers the newest release among the older ones, and the newer tag of two that are equal', () => {
      assert.equal(pickPreviousTag({devel: 53, rolling: 51, latest: 50}), 'rolling');
      assert.equal(pickPreviousTag({devel: 52, rolling: 50, latest: 50}), 'rolling');
    });

    it('falls back to the LTS when no release is older, or nothing could be read', () => {
      assert.equal(pickPreviousTag({devel: 50, rolling: 50, latest: 50}), 'latest');
      assert.equal(pickPreviousTag({devel: null, rolling: null, latest: null}), 'latest');
      assert.equal(pickPreviousTag({devel: null, rolling: 51, latest: 50}), 'rolling');
    });
  });

  it('builds the entries of the workflow: both desktops on two Ubuntu images, and AlmaLinux', () => {
    const matrix = buildMatrix({gnome: 'rolling', kde: 'latest'});
    assert.deepEqual(
      matrix.map((m) => [m.label, m.base, m.experimental]),
      [
        ['GNOME', 'ubuntu:rolling', false],
        ['KDE', 'ubuntu:latest', false],
        ['GNOME on Ubuntu devel', 'ubuntu:devel', true],
        ['KDE on Ubuntu devel', 'ubuntu:devel', true],
        ['GNOME on AlmaLinux', 'almalinux:latest', true],
      ],
    );
    assert.equal(matrix[4].dockerfile, 'Dockerfile.rhel');
    assert.match(String(matrix[4].files), /window-geometry/);
    assert.ok(matrix.slice(0, 4).every((m) => m.files === ''));
    assert.equal(new Set(matrix.map((m) => m.scope)).size, matrix.length);
    assert.deepEqual(matrix[1], {...matrix[1], target: 'kde', session: 'headless-kwin.sh', tests: 'run-kde-e2e.sh'});
  });

  it('leaves out the entries of a development image that could not be read', () => {
    const matrix = buildMatrix({gnome: 'latest', kde: 'latest'}, {gnome: false, kde: true});
    assert.deepEqual(
      matrix.map((m) => m.label),
      ['GNOME', 'KDE', 'KDE on Ubuntu devel', 'GNOME on AlmaLinux'],
    );
  });

  it('does not let a scope start with another one', () => {
    const scopes = buildMatrix({gnome: 'latest', kde: 'latest'}).map((m) => `${m.scope}-`);
    for (const scope of scopes) {
      assert.equal(scopes.filter((other) => other.startsWith(scope)).length, 1, scope);
    }
  });
});
