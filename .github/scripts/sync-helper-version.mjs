// Writes the version of the driver into the manifests and the lock file of the native helper and the streamer.
// `npm version` runs it through the `version` script, so each release of the driver carries a helper of the same version.
import {access, readFile, realpath, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {node} from 'appium/support.js';

const NATIVE = path.join(node.getModuleRootSync('@appium/linux-driver', fileURLToPath(import.meta.url)), 'native');
const CRATE = 'appium-linux-helper';
const STREAMER_CRATE = 'appium-linux-streamer';
const HELPER_MANIFEST = path.join('helper', 'Cargo.toml');
const STREAMER_MANIFEST = path.join('streamer', 'Cargo.toml');
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Sets the version of the helper crate in a `Cargo.toml` text.
 *
 * @throws {Error} If the `[package]` table has no `version`
 */
export function setManifestVersion(toml, version, crate = CRATE) {
  return replaceOnce(toml, /(^\[package\][^[]*?^version\s*=\s*)"[^"]*"/m, version, 'Cargo.toml', crate);
}

/**
 * Sets the version of the helper crate in a `Cargo.lock` text.
 *
 * @throws {Error} If the lock file has no entry of the crate
 */
export function setLockVersion(lock, version, crate = CRATE) {
  return replaceOnce(lock, new RegExp(`(^name = "${crate}"\\r?\\nversion = )"[^"]*"`, 'm'), version, 'Cargo.lock', crate);
}

/** Updates `native/helper/Cargo.toml`, `native/streamer/Cargo.toml` and `native/Cargo.lock` */
export async function syncHelperVersion(version, dir = NATIVE) {
  if (!SEMVER.test(version ?? '')) {
    throw new Error(`Invalid version '${version}'; expected the form '1.2.3'`);
  }
  for (const [file, setVersion] of [
    [HELPER_MANIFEST, setManifestVersion],
    ['Cargo.lock', setLockVersion],
  ]) {
    const target = path.join(dir, file);
    await writeFile(target, setVersion(await readFile(target, 'utf8'), version));
  }
  // The streamer is a crate of its own that ships with the helper
  const streamer = path.join(dir, STREAMER_MANIFEST);
  if (await exists(streamer)) {
    await writeFile(streamer, setManifestVersion(await readFile(streamer, 'utf8'), version, STREAMER_CRATE));
    const lock = path.join(dir, 'Cargo.lock');
    await writeFile(lock, setLockVersion(await readFile(lock, 'utf8'), version, STREAMER_CRATE));
  }
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function replaceOnce(text, pattern, version, name, crate = CRATE) {
  if (!pattern.test(text)) {
    throw new Error(`${name} has no version of ${crate} to update`);
  }
  return text.replace(pattern, `$1"${version}"`);
}

if (process.argv[1] && (await realpath(process.argv[1])) === (await realpath(fileURLToPath(import.meta.url)))) {
  try {
    await syncHelperVersion(process.argv[2] ?? process.env.npm_package_version);
  } catch (e) {
    process.stderr.write(`sync-helper-version: ${e.message}\n`);
    process.exitCode = 1;
  }
}
