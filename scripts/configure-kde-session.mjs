// Driver script: lets the native helper take screenshots and inject input in a KDE (KWin) session.
//   appium driver run linux configure-kde-session [-- --restore] [--helper <path>] [--streamer <path>] [--dir <applications directory>]
// Up to KWin 6.7, KWin offers screenshots and fake input only to a program whose desktop file asks for them. The script
// writes that file for the helper; KWin finds it on the next request, so the session need not restart. `--restore`
// removes the file. The streamer, which streams the screen through PipeWire, gets a file of its own, for KWin's
// `zkde_screencast_unstable_v1`, which KWin up to 6.7 offers to a program of that list only (no file if no streamer is installed).
// Paths of the options count from the directory of the shell. Run it again when the helper or the streamer moves, for
// instance after an upgrade of the driver.
import {mkdir, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

import {fs} from 'appium/support.js';

import {resolveFromShell} from './lib/paths.mjs';

const BINARY = 'appium-linux-helper';
const FILE_NAME = 'appium-linux-helper.desktop';
const STREAMER = 'appium-linux-streamer';
const STREAMER_FILE_NAME = 'appium-linux-streamer.desktop';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Where an executable is, by the order that the driver looks in; the option goes first. @returns null if there is none */
async function findBinary(binary, variable, explicit, what) {
  if (explicit && !(await fs.exists(explicit))) {
    throw new Error(`${what} ${explicit} does not exist`);
  }
  const candidates = [
    explicit,
    process.env[variable],
    path.join(ROOT, 'native', 'target', 'release', binary),
    path.join(ROOT, 'prebuilds', `${process.platform}-${process.arch}`, binary),
  ];
  for (const candidate of candidates) {
    if (candidate && (await fs.exists(candidate))) {
      return candidate;
    }
  }
  return null;
}

async function findHelper(explicit) {
  const found = await findBinary(BINARY, 'APPIUM_LINUX_HELPER', explicit, 'the helper');
  if (!found) {
    throw new Error(`the native helper was not found; build it with \`npm run build:helper\` or pass --helper <path>`);
  }
  return found;
}

/**
 * KWin reads `Exec` as KConfig does (two backslashes are one) and splits it with QProcess::splitCommand, which knows
 * double quotes only, so a path with whitespace is quoted and a backslash doubled. It compares the first word with the
 * resolved path of the program.
 *
 * @throws {Error} For a path with a double quote or a control character, which cannot be written for KWin
 */
function execValue(file) {
  if ([...file].some((c) => c === '"' || c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) {
    throw new Error(`the path of the helper has a double quote or a control character: ${JSON.stringify(file)}`);
  }
  const escaped = file.replace(/\\/g, '\\\\');
  return /\s/.test(file) ? `"${escaped}"` : escaped;
}

function desktopFile(helper) {
  return `${[
    '[Desktop Entry]',
    'Type=Application',
    'Name=Appium Linux helper',
    'NoDisplay=true',
    `Exec=${execValue(helper)}`,
    'X-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2',
    'X-KDE-Wayland-Interfaces=org_kde_kwin_fake_input',
  ].join('\n')}\n`;
}

function streamerDesktopFile(streamer) {
  return `${[
    '[Desktop Entry]',
    'Type=Application',
    'Name=Appium Linux streamer',
    'NoDisplay=true',
    `Exec=${execValue(streamer)}`,
    'X-KDE-Wayland-Interfaces=zkde_screencast_unstable_v1',
  ].join('\n')}\n`;
}

/** Writes the file if its content is not there already; KDE notices a changed directory, not a changed file, and a rename changes the directory */
async function writeDesktopFile(dir, name, content) {
  const target = path.join(dir, name);
  const unchanged = (await fs.exists(target)) && (await readFile(target, 'utf8')) === content;
  if (!unchanged) {
    await mkdir(dir, {recursive: true});
    const temp = `${target}.${process.pid}.tmp`;
    await writeFile(temp, content);
    await rename(temp, target);
  }
  return {target, unchanged};
}

async function main() {
  const {values} = parseArgs({
    options: {restore: {type: 'boolean'}, helper: {type: 'string'}, streamer: {type: 'string'}, dir: {type: 'string'}},
    allowPositionals: false,
  });
  const dir = values.dir
    ? resolveFromShell(values.dir)
    : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'applications');

  if (values.restore) {
    for (const name of [FILE_NAME, STREAMER_FILE_NAME]) {
      await rm(path.join(dir, name), {force: true});
      process.stdout.write(`Removed ${path.join(dir, name)}\n`);
    }
    return;
  }
  const helper = await realpath(await findHelper(values.helper && resolveFromShell(values.helper)));
  const written = await writeDesktopFile(dir, FILE_NAME, desktopFile(helper));
  process.stdout.write(`${written.unchanged ? 'Already in place' : 'Wrote'} ${written.target} for ${helper}\n`);
  process.stdout.write(
    'KWin now lets the helper take screenshots and inject input; that goes for every program that runs this executable.\n',
  );
  const found = await findBinary(
    STREAMER,
    'APPIUM_LINUX_STREAMER',
    values.streamer && resolveFromShell(values.streamer),
    'the streamer',
  );
  if (found) {
    const streamer = await realpath(found);
    const file = await writeDesktopFile(dir, STREAMER_FILE_NAME, streamerDesktopFile(streamer));
    process.stdout.write(`${file.unchanged ? 'Already in place' : 'Wrote'} ${file.target} for ${streamer}\n`);
    process.stdout.write('KWin now lets the streamer stream the screen through PipeWire.\n');
  } else {
    process.stdout.write('There is no streamer (appium-linux-streamer), so the screen is streamed as screenshots.\n');
  }
}

try {
  await main();
} catch (e) {
  process.stderr.write(`configure-kde-session: ${e.message}\n`);
  process.exitCode = 1;
}
