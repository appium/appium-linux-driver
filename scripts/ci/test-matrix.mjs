// Prints the matrix of the functional tests for `.github/workflows/functional-test.yml`, the way the Node.js versions
// of the unit tests come from a job: the Ubuntu images that carry the newest desktops are looked up, not written down.
//   node scripts/ci/test-matrix.mjs     prints `matrix=<JSON>` for $GITHUB_OUTPUT, and a table for $GITHUB_STEP_SUMMARY
// GNOME and KDE each run on `ubuntu:devel`, which has the newest of them, without holding a pull request back, and on the
// newest release of Ubuntu whose desktop is older than that one (a pull request needs those to pass). AlmaLinux stands
// for the RHEL family.
import { execFile } from "node:child_process";
import { appendFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
/** The tags of the Ubuntu image: the development release, the newest release, and the newest LTS */
export const TAGS = ["devel", "rolling", "latest"];
// The gnome-calculator of the RHEL family has no accessibility ids, so only the tests that do not look them up run there
const RHEL_TESTS = "build/test/functional/clipboard.test.js build/test/functional/window-geometry.test.js";
const DESKTOPS = { gnome: "gnome-shell", kde: "kwin-wayland" };

/** @returns The candidate version of each package in the output of `apt-cache policy <packages>`; null if it has none */
export function parsePolicy(output) {
  const candidates = {};
  let current = null;
  for (const line of output.split("\n")) {
    const name = /^(\S+):$/.exec(line)?.[1];
    if (name) {
      current = name;
      candidates[current] = null;
    } else if (current) {
      const version = /^\s+Candidate:\s+(\S+)/.exec(line)?.[1];
      if (version) {
        candidates[current] = version === "(none)" ? null : version;
      }
    }
  }
  return candidates;
}

/**
 * @returns The release of a desktop as a number to compare: 50 for GNOME Shell `50.1-0ubuntu1` (and `51~beta-0ubuntu1`
 *   is 51), 606 for KWin `4:6.6.6-0ubuntu1`; a Plasma beta, `6.6.90` and up, counts as the release that it leads to
 */
export function getRelease(desktop, version) {
  const [major, minor = 0, patch = 0] = version
    .replace(/^\d+:/, "")
    .split(".")
    .map((part) => parseInt(part, 10));
  if (desktop === "gnome") {
    return major;
  }
  return major * 100 + minor + (patch >= 80 ? 1 : 0);
}

/**
 * @param releases - The release of the desktop in each tag of the Ubuntu image, null if it has none
 * @returns The tag to run a pull request on: the one with the newest release below that of `devel`, else `latest`
 */
export function pickPreviousTag(releases) {
  const older = ["rolling", "latest"]
    .filter((tag) => releases[tag] != null && (releases.devel == null || releases[tag] < releases.devel))
    .sort((a, b) => releases[b] - releases[a]);
  return older[0] ?? "latest";
}

/**
 * @param previous - The tag to run a pull request on for each desktop, `{gnome, kde}`
 * @param hasDevel - Whether `ubuntu:devel` could be read for each desktop; without it, its entries would only fail
 * @returns The entries of the matrix
 */
export function buildMatrix(previous, hasDevel = { gnome: true, kde: true }) {
  const buildEntry = (label, desktop, base, scope, experimental, dockerfile = "Dockerfile", files = "") => ({
    label,
    target: desktop,
    base,
    dockerfile,
    files,
    scope,
    experimental,
    session: desktop === "gnome" ? "headless-gnome.sh" : "headless-kwin.sh",
    tests: desktop === "gnome" ? "run-e2e.sh" : "run-kde-e2e.sh",
  });
  // A scope is not a prefix of another one: the cargo cache falls back to the keys that start with it
  return [
    buildEntry("GNOME", "gnome", `ubuntu:${previous.gnome}`, "gnome", false),
    buildEntry("KDE", "kde", `ubuntu:${previous.kde}`, "kde", false),
    ...(hasDevel.gnome ? [buildEntry("GNOME on Ubuntu devel", "gnome", "ubuntu:devel", "devel-gnome", true)] : []),
    ...(hasDevel.kde ? [buildEntry("KDE on Ubuntu devel", "kde", "ubuntu:devel", "devel-kde", true)] : []),
    buildEntry("GNOME on AlmaLinux", "gnome", "almalinux:latest", "rhel-gnome", true, "Dockerfile.rhel", RHEL_TESTS),
  ];
}

/** @returns The desktop releases in an image of Ubuntu, `{gnome, kde}`, each null if it could not be read */
async function readImage(tag) {
  try {
    const { stdout } = await exec("docker", [
      "run",
      "--rm",
      `ubuntu:${tag}`,
      "sh",
      "-c",
      `apt-get update -qq >/dev/null 2>&1 && apt-cache policy ${Object.values(DESKTOPS).join(" ")}`,
    ]);
    const candidates = parsePolicy(stdout);
    return Object.fromEntries(
      Object.entries(DESKTOPS).map(([desktop, name]) => [
        desktop,
        candidates[name] ? getRelease(desktop, candidates[name]) : null,
      ]),
    );
  } catch (e) {
    process.stderr.write(`ubuntu:${tag} could not be read: ${e.message}\n`);
    return { gnome: null, kde: null };
  }
}

async function main() {
  const images = Object.fromEntries(await Promise.all(TAGS.map(async (tag) => [tag, await readImage(tag)])));
  // The gate needs the newest LTS; a gap elsewhere only narrows the matrix, which an annotation reports
  if (images.latest.gnome == null && images.latest.kde == null) {
    throw new Error("ubuntu:latest could not be read, so the images of the pull request are unknown");
  }
  for (const tag of TAGS) {
    for (const desktop of Object.keys(DESKTOPS)) {
      if (images[tag][desktop] == null) {
        process.stderr.write(`::warning::The version of ${desktop} in ubuntu:${tag} is unknown\n`);
      }
    }
  }
  const previous = Object.fromEntries(
    Object.keys(DESKTOPS).map((desktop) => [
      desktop,
      pickPreviousTag(Object.fromEntries(TAGS.map((tag) => [tag, images[tag][desktop]]))),
    ]),
  );
  const rows = TAGS.map((tag) => `| ubuntu:${tag} | ${images[tag].gnome ?? "?"} | ${images[tag].kde ?? "?"} |`);
  const summary = [
    "| Image | GNOME Shell | KWin (major*100 + minor) |",
    "|--|--|--|",
    ...rows,
    "",
    `Pull requests run GNOME on ubuntu:${previous.gnome} and KDE on ubuntu:${previous.kde}.`,
    "",
  ].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  process.stderr.write(summary);
  process.stdout.write(
    `matrix=${JSON.stringify(buildMatrix(previous, { gnome: images.devel.gnome != null, kde: images.devel.kde != null }))}\n`,
  );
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
