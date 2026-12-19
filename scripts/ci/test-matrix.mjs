// Prints the matrix of the functional tests for `.github/workflows/functional-test.yml`, the way the Node.js versions
// of the unit tests come from a job: the Ubuntu images that carry the newest desktops are looked up, not written down.
//   node scripts/ci/test-matrix.mjs     prints `matrix=<JSON>` for $GITHUB_OUTPUT, and a table for $GITHUB_STEP_SUMMARY
// GNOME and KDE each run on `ubuntu:devel`, which has the newest of them, without holding a pull request back, and on the
// newest release of Ubuntu whose desktop is older than that one (a pull request needs those to pass). AlmaLinux stands
// for the RHEL family.
import {execFile} from 'node:child_process';
import {appendFile, realpath} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const exec = promisify(execFile);
/** The tags of the Ubuntu image: the development release, the newest release, and the newest LTS */
export const TAGS = ['devel', 'rolling', 'latest'];
const DESKTOPS = {gnome: 'gnome-shell', kde: 'kwin-wayland'};

/** @returns The candidate version of each package in the output of `apt-cache policy <packages>`; null if it has none */
export function parsePolicy(output) {
  const candidates = {};
  let current = null;
  for (const line of output.split('\n')) {
    const name = /^(\S+):$/.exec(line)?.[1];
    if (name) {
      current = name;
      candidates[current] = null;
    } else if (current) {
      const version = /^\s+Candidate:\s+(\S+)/.exec(line)?.[1];
      if (version) {
        candidates[current] = version === '(none)' ? null : version;
      }
    }
  }
  return candidates;
}

/** @returns The release of a desktop as a number to compare: 50 for GNOME Shell `50.1-0ubuntu1`, 606 for KWin `4:6.6.6-0ubuntu1` */
export function release(desktop, version) {
  const [major, minor] = version.replace(/^\d+:/, '').split('.');
  return desktop === 'gnome' ? Number(major) : Number(major) * 100 + Number(minor);
}

/**
 * @param releases - The release of the desktop in each tag of the Ubuntu image, null if it has none
 * @returns The tag to run a pull request on: the one with the newest release below that of `devel`, else `latest`
 */
export function previousTag(releases) {
  const older = ['rolling', 'latest']
    .filter((tag) => releases[tag] != null && (releases.devel == null || releases[tag] < releases.devel))
    .sort((a, b) => releases[b] - releases[a]);
  return older[0] ?? 'latest';
}

/** @returns The entries of the matrix, from the tag to run a pull request on for each desktop */
export function buildMatrix(previous) {
  const entry = (label, desktop, base, scope, experimental, dockerfile = 'Dockerfile') => ({
    label,
    target: desktop,
    base,
    dockerfile,
    scope,
    experimental,
    session: desktop === 'gnome' ? 'headless-gnome.sh' : 'headless-kwin.sh',
    tests: desktop === 'gnome' ? 'run-e2e.sh' : 'run-kde-e2e.sh',
  });
  return [
    entry('GNOME', 'gnome', `ubuntu:${previous.gnome}`, 'gnome', false),
    entry('KDE', 'kde', `ubuntu:${previous.kde}`, 'kde', false),
    entry('GNOME on Ubuntu devel', 'gnome', 'ubuntu:devel', 'gnome-devel', true),
    entry('KDE on Ubuntu devel', 'kde', 'ubuntu:devel', 'kde-devel', true),
    entry('GNOME on AlmaLinux', 'gnome', 'almalinux:latest', 'gnome-rhel', true, 'Dockerfile.rhel'),
  ];
}

/** @returns The desktop releases in an image of Ubuntu, `{gnome, kde}`, each null if it could not be read */
async function readImage(tag) {
  try {
    const {stdout} = await exec('docker', [
      'run',
      '--rm',
      `ubuntu:${tag}`,
      'sh',
      '-c',
      `apt-get update -qq >/dev/null 2>&1 && apt-cache policy ${Object.values(DESKTOPS).join(' ')}`,
    ]);
    const candidates = parsePolicy(stdout);
    return Object.fromEntries(
      Object.entries(DESKTOPS).map(([desktop, name]) => [
        desktop,
        candidates[name] ? release(desktop, candidates[name]) : null,
      ]),
    );
  } catch (e) {
    process.stderr.write(`ubuntu:${tag} could not be read: ${e.message}\n`);
    return {gnome: null, kde: null};
  }
}

async function main() {
  const images = Object.fromEntries(await Promise.all(TAGS.map(async (tag) => [tag, await readImage(tag)])));
  const previous = Object.fromEntries(
    Object.keys(DESKTOPS).map((desktop) => [
      desktop,
      previousTag(Object.fromEntries(TAGS.map((tag) => [tag, images[tag][desktop]]))),
    ]),
  );
  const rows = TAGS.map((tag) => `| ubuntu:${tag} | ${images[tag].gnome ?? '?'} | ${images[tag].kde ?? '?'} |`);
  const summary = [
    '| Image | GNOME Shell | KWin (major*100 + minor) |',
    '|--|--|--|',
    ...rows,
    '',
    `Pull requests run GNOME on ubuntu:${previous.gnome} and KDE on ubuntu:${previous.kde}.`,
    '',
  ].join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  process.stderr.write(summary);
  process.stdout.write(`matrix=${JSON.stringify(buildMatrix(previous))}\n`);
}

// Compared by their real paths, since the script may be started through a link
const [started, self] = await Promise.all([
  process.argv[1] ? realpath(process.argv[1]) : null,
  realpath(fileURLToPath(import.meta.url)),
]);
if (started === self) {
  try {
    await main();
  } catch (e) {
    process.stderr.write(`test-matrix: ${e.message}\n`);
    process.exitCode = 1;
  }
}
