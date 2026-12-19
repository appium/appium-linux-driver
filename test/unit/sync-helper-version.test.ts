import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';

import {getModuleRoot} from '../../lib/utils/index.js';

interface Sync {
  setManifestVersion(toml: string, version: string): string;
  setLockVersion(lock: string, version: string): string;
  syncHelperVersion(version: string, dir?: string): Promise<void>;
}

const ROOT = getModuleRoot();
const SCRIPT = path.join(ROOT, '.github', 'scripts', 'sync-helper-version.mjs');
const {setManifestVersion, setLockVersion, syncHelperVersion} = (await import(pathToFileURL(SCRIPT).href)) as Sync;

const TOML = `[package]
name = "appium-linux-helper"
version = "0.0.0"
edition = "2021"

[dependencies]
serde = { version = "1", features = ["derive"] }
`;
const LOCK = `version = 4

[[package]]
name = "adler2"
version = "2.0.1"

[[package]]
name = "appium-linux-helper"
version = "0.0.0"
dependencies = [
 "serde",
]
`;

describe('sync-helper-version', function () {
  it('sets the version of the package only', function () {
    const toml = setManifestVersion(TOML, '1.2.3');
    assert.match(toml, /^version = "1\.2\.3"$/m);
    assert.match(toml, /serde = \{ version = "1"/);
  });

  it('sets the version of the helper in the lock file only', function () {
    const lock = setLockVersion(LOCK, '1.2.3-beta.1');
    assert.match(lock, /name = "appium-linux-helper"\nversion = "1\.2\.3-beta\.1"/);
    assert.match(lock, /name = "adler2"\nversion = "2\.0\.1"/);
  });

  it('fails when there is nothing to update', function () {
    assert.throws(() => setManifestVersion('[dependencies]\n', '1.0.0'), /no version/);
    assert.throws(() => setLockVersion('version = 4\n', '1.0.0'), /no version/);
  });

  it('rejects an invalid version', async function () {
    await assert.rejects(syncHelperVersion('v1.0'), /Invalid version/);
    await assert.rejects(syncHelperVersion(undefined as unknown as string), /Invalid version/);
  });

  it('writes both files', async function () {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sync-helper-'));
    await writeFile(path.join(dir, 'Cargo.toml'), TOML);
    await writeFile(path.join(dir, 'Cargo.lock'), LOCK);
    await syncHelperVersion('2.0.0', dir);
    assert.match(await readFile(path.join(dir, 'Cargo.toml'), 'utf8'), /^version = "2\.0\.0"$/m);
    assert.match(await readFile(path.join(dir, 'Cargo.lock'), 'utf8'), /helper"\nversion = "2\.0\.0"/);
  });

  it('keeps the helper of the repository at the version of the driver', async function () {
    const {version} = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    const native = path.join(ROOT, 'native');
    assert.equal(
      setManifestVersion(await readFile(path.join(native, 'Cargo.toml'), 'utf8'), version),
      await readFile(path.join(native, 'Cargo.toml'), 'utf8'),
    );
    assert.equal(
      setLockVersion(await readFile(path.join(native, 'Cargo.lock'), 'utf8'), version),
      await readFile(path.join(native, 'Cargo.lock'), 'utf8'),
    );
  });
});
