import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';

import {getModuleRoot} from '../../lib/utils/index.js';

interface Sync {
  setManifestVersion(toml: string, version: string): string;
  setLockVersion(lock: string, version: string, crate?: string): string;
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
    await mkdir(path.join(dir, 'helper'));
    await writeFile(path.join(dir, 'helper', 'Cargo.toml'), TOML);
    await writeFile(path.join(dir, 'Cargo.lock'), LOCK);
    await syncHelperVersion('2.0.0', dir);
    assert.match(await readFile(path.join(dir, 'helper', 'Cargo.toml'), 'utf8'), /^version = "2\.0\.0"$/m);
    assert.match(await readFile(path.join(dir, 'Cargo.lock'), 'utf8'), /helper"\nversion = "2\.0\.0"/);
  });

  it('writes the version of the streamer as well, if there is one', async function () {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sync-streamer-'));
    await mkdir(path.join(dir, 'helper'));
    await mkdir(path.join(dir, 'streamer'));
    await writeFile(path.join(dir, 'helper', 'Cargo.toml'), TOML);
    await writeFile(path.join(dir, 'streamer', 'Cargo.toml'), TOML.replace('helper', 'streamer'));
    await writeFile(
      path.join(dir, 'Cargo.lock'),
      `${LOCK}\n[[package]]\nname = "appium-linux-streamer"\nversion = "0.0.0"\n`,
    );
    await syncHelperVersion('3.1.0', dir);
    assert.match(await readFile(path.join(dir, 'streamer', 'Cargo.toml'), 'utf8'), /^version = "3\.1\.0"$/m);
    const lock = await readFile(path.join(dir, 'Cargo.lock'), 'utf8');
    assert.match(lock, /name = "appium-linux-streamer"\nversion = "3\.1\.0"/);
    assert.match(lock, /name = "appium-linux-helper"\nversion = "3\.1\.0"/);
  });

  it('keeps the helper of the repository at the version of the driver', async function () {
    const {version} = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    const native = path.join(ROOT, 'native');
    const helper = await readFile(path.join(native, 'helper', 'Cargo.toml'), 'utf8');
    assert.equal(setManifestVersion(helper, version), helper);
    assert.equal(
      setLockVersion(await readFile(path.join(native, 'Cargo.lock'), 'utf8'), version),
      await readFile(path.join(native, 'Cargo.lock'), 'utf8'),
    );
    const streamer = await readFile(path.join(native, 'streamer', 'Cargo.toml'), 'utf8');
    assert.equal(setManifestVersion(streamer, version), streamer);
    const lock = await readFile(path.join(native, 'Cargo.lock'), 'utf8');
    assert.equal(setLockVersion(lock, version, 'appium-linux-streamer'), lock);
  });
});
