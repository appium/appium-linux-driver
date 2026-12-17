// Driver script: installs the GNOME Shell extension that lets the driver read and move windows under GNOME (Mutter).
//   appium driver run linux install-gnome-extension [-- --uninstall] [--no-enable] [--dir <extensions directory>]
// GNOME Shell finds extensions when it starts, so the session has to be restarted (log out and in) afterwards.
import {spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'native', 'shell-extension');
const {uuid} = JSON.parse(readFileSync(path.join(source, 'metadata.json'), 'utf8'));

function log(message) {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`install-gnome-extension: ${message}\n`);
  process.exit(1);
}

/** @returns The value of the option that follows the flag, or undefined */
function readOption(args, flag) {
  const index = args.indexOf(flag);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    fail(`${flag} needs a value`);
  }
  return value;
}

/** Changes the list of enabled extensions of GNOME Shell; that is what `gnome-extensions enable` does too, but it needs a shell that already knows the extension */
function setEnabled(enable) {
  const get = spawnSync('gsettings', ['get', 'org.gnome.shell', 'enabled-extensions'], {encoding: 'utf8'});
  if (get.error || get.status !== 0) {
    log('gsettings is not available, so the extension is not enabled. Enable it with `gnome-extensions enable`.');
    return;
  }
  const list = [...get.stdout.matchAll(/'([^']*)'/g)].map((m) => m[1]).filter((id) => id !== uuid);
  if (enable) {
    list.push(uuid);
  }
  const value = `[${list.map((id) => `'${id}'`).join(', ')}]`;
  const set = spawnSync('gsettings', ['set', 'org.gnome.shell', 'enabled-extensions', value], {encoding: 'utf8'});
  if (set.status !== 0) {
    fail(`could not change the enabled extensions: ${set.stderr.trim()}`);
  }
  log(enable ? 'Enabled the extension.' : 'Disabled the extension.');
}

function main() {
  const args = process.argv.slice(2);
  const known = new Set(['--uninstall', '--no-enable', '--dir']);
  const dirOption = readOption(args, '--dir');
  for (const arg of args.filter((a) => a.startsWith('--'))) {
    if (!known.has(arg)) {
      fail(`unknown option ${arg}`);
    }
  }
  const root =
    dirOption ??
    path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'gnome-shell', 'extensions');
  const target = path.join(root, uuid);
  const noEnable = args.includes('--no-enable');

  if (args.includes('--uninstall')) {
    rmSync(target, {recursive: true, force: true});
    log(`Removed ${target}`);
    if (!noEnable) {
      setEnabled(false);
    }
    return;
  }
  mkdirSync(root, {recursive: true});
  rmSync(target, {recursive: true, force: true});
  cpSync(source, target, {recursive: true});
  log(`Installed the extension into ${target}`);
  if (!noEnable) {
    setEnabled(true);
  }
  log('Log out and in again (GNOME Shell loads extensions when it starts) for the driver to see it.');
}

main();
