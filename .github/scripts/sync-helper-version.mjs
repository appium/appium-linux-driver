// Writes the version of the driver into the manifest and the lock file of the native helper.
// `npm version` runs it through the `version` script, so each release of the driver carries a helper of the same version.
import {readFile, realpath, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {node} from 'appium/support.js';

const NATIVE = path.join(node.getModuleRootSync('appium-linux-driver', fileURLToPath(import.meta.url)), 'native');
const CRATE = 'appium-linux-helper';
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Sets the version of the helper crate in a `Cargo.toml` text.
 *
 * @throws {Error} If the `[package]` table has no `version`
 */
export function setManifestVersion(toml, version) {
  return replaceOnce(toml, /(^\[package\][^[]*?^version\s*=\s*)"[^"]*"/m, version, 'Cargo.toml');
}

/**
 * Sets the version of the helper crate in a `Cargo.lock` text.
 *
 * @throws {Error} If the lock file has no entry of the crate
 */
export function setLockVersion(lock, version) {
  return replaceOnce(lock, new RegExp(`(^name = "${CRATE}"\\r?\\nversion = )"[^"]*"`, 'm'), version, 'Cargo.lock');
}

/** Updates `native/Cargo.toml` and `native/Cargo.lock` */
export async function syncHelperVersion(version, dir = NATIVE) {
  if (!SEMVER.test(version ?? '')) {
    throw new Error(`Invalid version '${version}'; expected the form '1.2.3'`);
  }
  for (const [file, setVersion] of [
    ['Cargo.toml', setManifestVersion],
    ['Cargo.lock', setLockVersion],
  ]) {
    const target = path.join(dir, file);
    await writeFile(target, setVersion(await readFile(target, 'utf8'), version));
  }
}

function replaceOnce(text, pattern, version, name) {
  if (!pattern.test(text)) {
    throw new Error(`${name} has no version of ${CRATE} to update`);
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
