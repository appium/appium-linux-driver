// Finds the newest GNOME Shell that the window extension does not list yet, and adds a version to its metadata.
//   node scripts/ci/gnome-shell-versions.mjs missing   prints the newest major version of GNOME Shell (a beta counts)
//                                                      if it is newer than every listed one, else nothing
//   node scripts/ci/gnome-shell-versions.mjs listed <n>  exits with 0 if the metadata lists the version n, else with 1
//   node scripts/ci/gnome-shell-versions.mjs add <n>   lists the version n in native/shell-extension/metadata.json
import {execFile} from 'node:child_process';
import {readFile, realpath, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const exec = promisify(execFile);

const REPOSITORY = 'https://gitlab.gnome.org/GNOME/gnome-shell.git';
const METADATA = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'native',
  'shell-extension',
  'metadata.json',
);

/**
 * @param tags - The output of `git ls-remote --tags`, or the names of the tags
 * @returns The newest major version that has a beta, a release candidate or a release (`51.beta`, `51.rc`, `51.0`),
 *   not an alpha; null if there is none
 */
export function newestMajor(tags) {
  const majors = tags
    .split('\n')
    .map(
      (line) =>
        /refs\/tags\/(\d+)\.(?:beta|rc|\d+)(?:\^\{\})?$/.exec(line.trim()) ??
        /^(\d+)\.(?:beta|rc|\d+)$/.exec(line.trim()),
    )
    .filter(Boolean)
    .map((match) => Number(match[1]));
  return majors.length > 0 ? Math.max(...majors) : null;
}

/** @returns The versions that the `shell-version` of the metadata lists, as numbers */
export function listedVersions(metadata) {
  return JSON.parse(metadata)['shell-version'].map((v) => Number.parseInt(v, 10));
}

/** @returns The text of the metadata with the version listed, in order; it is returned as it is if it is listed */
export function withVersion(metadata, version) {
  const listed = JSON.parse(metadata)['shell-version'];
  if (listed.map(String).includes(String(version))) {
    return metadata;
  }
  const versions = [...listed, String(version)].sort((a, b) => Number(a) - Number(b));
  const list = `[${versions.map((v) => `"${v}"`).join(', ')}]`;
  return metadata.replace(/"shell-version":\s*\[[^\]]*\]/, `"shell-version": ${list}`);
}

async function main(command, argument) {
  if (command === 'missing') {
    const {stdout} = await exec('git', ['ls-remote', '--tags', REPOSITORY]);
    const newest = newestMajor(stdout);
    if (newest !== null && newest > Math.max(...listedVersions(await readFile(METADATA, 'utf8')))) {
      process.stdout.write(`${newest}\n`);
    }
  } else if (command === 'listed' && /^\d+$/.test(argument ?? '')) {
    const listed = listedVersions(await readFile(METADATA, 'utf8'));
    process.exitCode = listed.includes(Number(argument)) ? 0 : 1;
  } else if (command === 'add' && /^\d+$/.test(argument ?? '')) {
    await writeFile(METADATA, withVersion(await readFile(METADATA, 'utf8'), argument));
  } else {
    process.stderr.write('usage: gnome-shell-versions.mjs missing | listed <major version> | add <major version>\n');
    process.exitCode = 2;
  }
}

// Compared by their real paths, since the script may be started through a link
const [started, self] = await Promise.all([
  process.argv[1] ? realpath(process.argv[1]) : null,
  realpath(fileURLToPath(import.meta.url)),
]);
if (started === self) {
  try {
    await main(process.argv[2], process.argv[3]);
  } catch (e) {
    process.stderr.write(`gnome-shell-versions: ${e.message}\n`);
    process.exitCode = 1;
  }
}
