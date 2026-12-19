import assert from 'node:assert/strict';
import path from 'node:path';
import {describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';

interface Versions {
  newestMajor(tags: string): number | null;
  listedVersions(metadata: string): number[];
  withVersion(metadata: string, version: number | string): string;
}

const SCRIPT = path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'ci', 'gnome-shell-versions.mjs');
const {newestMajor, listedVersions, withVersion} = (await import(pathToFileURL(SCRIPT).href)) as Versions;
const METADATA = '{\n  "uuid": "x",\n  "shell-version": ["49", "50"],\n  "url": "u"\n}\n';

describe('gnome-shell-versions', () => {
  it('takes the newest major version that has a beta, a release candidate or a release', () => {
    const tags = [
      'a1\trefs/tags/50.0',
      'a2\trefs/tags/50.1^{}',
      'a3\trefs/tags/51.alpha',
      'a4\trefs/tags/51.beta^{}',
      'a5\trefs/tags/3.38.6',
    ].join('\n');
    assert.equal(newestMajor(tags), 51);
  });

  it('does not count an alpha', () => {
    assert.equal(newestMajor('a1\trefs/tags/50.1\na2\trefs/tags/51.alpha\na3\trefs/tags/51.alpha^{}'), 50);
  });

  it('knows no version for no tags', () => {
    assert.equal(newestMajor(''), null);
  });

  it('reads the listed versions', () => {
    assert.deepEqual(listedVersions(METADATA), [49, 50]);
  });

  it('lists a version in order and leaves the rest of the file as it is', () => {
    assert.equal(withVersion(METADATA, 51), METADATA.replace('["49", "50"]', '["49", "50", "51"]'));
    assert.equal(withVersion(METADATA, '48'), METADATA.replace('["49", "50"]', '["48", "49", "50"]'));
  });

  it('does not list a version twice', () => {
    assert.equal(withVersion(METADATA, 50), METADATA);
  });
});
