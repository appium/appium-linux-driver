// Installs or removes the GNOME Shell extension that lets the driver read and move windows under GNOME (Mutter); the
// driver scripts install-gnome-extension and uninstall-gnome-extension call it.
// GNOME Shell finds extensions when it starts, so the session has to be restarted (log out and in) afterwards.
import {spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'native', 'shell-extension');
const {uuid, 'shell-version': shellVersions} = JSON.parse(readFileSync(path.join(source, 'metadata.json'), 'utf8'));

/**
 * @param mode - `install` or `uninstall`
 * @param args - The options of the script: `--files-only` and `--dir <extensions directory>`
 */
export function run(mode, args) {
  try {
    if (mode === 'uninstall') {
      uninstall(parseOptions(args));
    } else {
      install(parseOptions(args));
    }
  } catch (e) {
    process.stderr.write(`${mode}-gnome-extension: ${e.message}\n`);
    process.exit(1);
  }
}

function install(options) {
  const target = path.join(getExtensionsDir(options), uuid);
  mkdirSync(path.dirname(target), {recursive: true});
  rmSync(target, {recursive: true, force: true});
  cpSync(source, target, {recursive: true});
  log(`Installed the extension into ${target}`);
  warnAboutVersion();
  if (!options['files-only']) {
    setEnabled(true);
  }
  log('Log out and in again (GNOME Shell loads extensions when it starts) for the driver to see it.');
}

function uninstall(options) {
  const target = path.join(getExtensionsDir(options), uuid);
  rmSync(target, {recursive: true, force: true});
  log(`Removed ${target}`);
  if (!options['files-only']) {
    setEnabled(false);
  }
}

/** @returns The options of the script; it throws on one that it does not know, or one that lacks its value */
function parseOptions(args) {
  return parseArgs({
    args,
    options: {'files-only': {type: 'boolean'}, dir: {type: 'string'}},
    allowPositionals: false,
  }).values;
}

function getExtensionsDir(options) {
  return (
    options.dir ??
    path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'gnome-shell', 'extensions')
  );
}

function log(message) {
  process.stdout.write(`${message}\n`);
}

/** The shell loads an extension only for the versions that its metadata lists, and says nothing otherwise */
function warnAboutVersion() {
  const result = spawnSync('gnome-shell', ['--version'], {encoding: 'utf8'});
  const major = /(\d+)(?:\.\d+)*\s*$/.exec(result.stdout?.trim() ?? '')?.[1];
  if (major && !shellVersions.includes(major)) {
    process.stderr.write(
      `Warning: this is GNOME Shell ${major}, and the extension supports ${shellVersions.join(', ')} only, ` +
        'so the shell will not load it.\n',
    );
  }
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
    throw new Error(`could not change the enabled extensions: ${set.stderr.trim()}`);
  }
  log(enable ? 'Enabled the extension.' : 'Disabled the extension.');
}
