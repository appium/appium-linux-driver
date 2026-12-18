// Driver script: lets the native helper take screenshots and inject input in a KDE (KWin) session.
//   appium driver run linux configure-kde-session [-- --restore] [--helper <path>] [--dir <applications directory>]
// Up to KWin 6.7, KWin offers screenshots and fake input only to a program whose desktop file asks for them. The script
// writes that file for the helper; KWin finds it on the next request, so the session need not restart. `--restore`
// removes the file. Run it again when the helper moves, for instance after an upgrade of the driver.
import {existsSync} from 'node:fs';
import {mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const BINARY = 'appium-linux-helper';
const FILE_NAME = 'appium-linux-helper.desktop';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Where the helper is, by the order that the driver looks in; `--helper` goes first */
function findHelper(explicit) {
  if (explicit && !existsSync(explicit)) {
    throw new Error(`the helper ${explicit} does not exist`);
  }
  const candidates = [
    explicit,
    process.env.APPIUM_LINUX_HELPER,
    path.join(ROOT, 'native', 'target', 'release', BINARY),
    path.join(ROOT, 'prebuilds', `${process.platform}-${process.arch}`, BINARY),
  ];
  const found = candidates.find((c) => c && existsSync(c));
  if (!found) {
    throw new Error(`the native helper was not found; build it with \`npm run build:helper\` or pass --helper <path>`);
  }
  return found;
}

/** KWin compares the resolved path of the program with the first word of `Exec`, so the path is quoted for that */
function quoteExec(file) {
  return /[\s"'\\`$<>~|&;*?#()%]/.test(file) ? `"${file.replace(/(["\\`$])/g, '\\$1').replace(/%/g, '%%')}"` : file;
}

function desktopFile(helper) {
  return `${[
    '[Desktop Entry]',
    'Type=Application',
    'Name=Appium Linux helper',
    'NoDisplay=true',
    `Exec=${quoteExec(helper)}`,
    'X-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2',
    'X-KDE-Wayland-Interfaces=org_kde_kwin_fake_input',
  ].join('\n')}\n`;
}

async function main() {
  const {values} = parseArgs({
    options: {restore: {type: 'boolean'}, helper: {type: 'string'}, dir: {type: 'string'}},
    allowPositionals: false,
  });
  const dir =
    values.dir ?? path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'applications');
  const target = path.join(dir, FILE_NAME);

  if (values.restore) {
    await rm(target, {force: true});
    process.stdout.write(`Removed ${target}\n`);
    return;
  }
  const helper = await realpath(findHelper(values.helper));
  const content = desktopFile(helper);
  const unchanged = existsSync(target) && (await readFile(target, 'utf8')) === content;
  if (!unchanged) {
    await mkdir(dir, {recursive: true});
    await writeFile(target, content);
  }
  process.stdout.write(`${unchanged ? 'Already in place' : 'Wrote'} ${target} for ${helper}\n`);
  process.stdout.write(
    'KWin now lets the helper take screenshots and inject input; that goes for every program that runs this executable.\n',
  );
}

try {
  await main();
} catch (e) {
  process.stderr.write(`configure-kde-session: ${e.message}\n`);
  process.exitCode = 1;
}
