import assert from 'node:assert/strict';
import path from 'node:path';
import {describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';

interface Matrix {
  parsePolicy(output: string): Record<string, string | null>;
  release(desktop: 'gnome' | 'kde', version: string): number;
  previousTag(releases: Record<string, number | null>): string;
  buildMatrix(previous: {gnome: string; kde: string}): Array<Record<string, unknown>>;
}

const SCRIPT = path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'ci', 'test-matrix.mjs');
const {parsePolicy, release, previousTag, buildMatrix} = (await import(pathToFileURL(SCRIPT).href)) as Matrix;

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
    assert.equal(release('gnome', '50.1-0ubuntu1.5'), 50);
    assert.equal(release('kde', '4:6.6.6-0ubuntu1'), 606);
    assert.ok(release('kde', '4:6.10.0-0ubuntu1') > release('kde', '4:6.9.5-0ubuntu1'));
  });

  describe('previousTag', () => {
    it('takes the newest release that is older than the development one', () => {
      assert.equal(previousTag({devel: 52, rolling: 51, latest: 50}), 'rolling');
    });

    it('skips a release that has the development version, and takes the LTS', () => {
      assert.equal(previousTag({devel: 51, rolling: 51, latest: 50}), 'latest');
    });

    it('prefers the newest release among the older ones, and the newer tag of two that are equal', () => {
      assert.equal(previousTag({devel: 53, rolling: 51, latest: 50}), 'rolling');
      assert.equal(previousTag({devel: 52, rolling: 50, latest: 50}), 'rolling');
    });

    it('falls back to the LTS when no release is older, or nothing could be read', () => {
      assert.equal(previousTag({devel: 50, rolling: 50, latest: 50}), 'latest');
      assert.equal(previousTag({devel: null, rolling: null, latest: null}), 'latest');
      assert.equal(previousTag({devel: null, rolling: 51, latest: 50}), 'rolling');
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
    assert.equal(new Set(matrix.map((m) => m.scope)).size, matrix.length);
    assert.deepEqual(matrix[1], {...matrix[1], target: 'kde', session: 'headless-kwin.sh', tests: 'run-kde-e2e.sh'});
  });
});
