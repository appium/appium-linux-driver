// Installs or removes the GNOME Shell extension that lets the driver read and move windows under GNOME (Mutter); the
// driver script configure-gnome-session calls it.
// GNOME Shell finds extensions when it starts, so the session has to be restarted (log out and in) afterwards.
import {execFile} from 'node:child_process';
import {cp, mkdir, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {GsettingsMissingError, gsettings} from './gsettings.mjs';
import {resolveFromShell} from './paths.mjs';

const exec = promisify(execFile);
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'native', 'shell-extension');
const {uuid, 'shell-version': shellVersions} = JSON.parse(await readFile(path.join(source, 'metadata.json'), 'utf8'));

/**
 * Copies the extension to the extensions directory, replacing an older copy, and enables it
 *
 * @param options - `dir`: the extensions directory instead of the one of the user; `files-only`: leave the enabled
 *   extensions alone
 */
export async function install(options) {
  const target = path.join(getExtensionsDir(options), uuid);
  await mkdir(path.dirname(target), {recursive: true});
  await rm(target, {recursive: true, force: true});
  await cp(source, target, {recursive: true});
  log(`Installed the extension into ${target}`);
  await warnAboutVersion();
  if (!options['files-only']) {
    await setEnabled(true);
  }
  log('Log out and in again (GNOME Shell loads extensions when it starts) for the driver to see it.');
  log(
    'While it is enabled, any program on the session bus can read and move windows, take screenshots and read and set the clipboard: do not enable it in a session that runs untrusted programs.',
  );
}

/**
 * Removes the extension, and takes it out of the enabled extensions
 *
 * @param options - The same as of `install`
 */
export async function uninstall(options) {
  const target = path.join(getExtensionsDir(options), uuid);
  await rm(target, {recursive: true, force: true});
  log(`Removed ${target}`);
  if (!options['files-only']) {
    await setEnabled(false);
  }
}

function getExtensionsDir(options) {
  return (
    (options.dir && resolveFromShell(options.dir)) ||
    path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'gnome-shell', 'extensions')
  );
}

function log(message) {
  process.stdout.write(`${message}\n`);
}

/** The shell loads an extension only for the versions that its metadata lists, and says nothing otherwise */
async function warnAboutVersion() {
  const {stdout} = await exec('gnome-shell', ['--version']).catch(() => ({stdout: ''}));
  const major = /GNOME Shell (\d+)/.exec(stdout)?.[1];
  if (major && !shellVersions.includes(major)) {
    process.stderr.write(
      `Warning: this is GNOME Shell ${major}, and the extension supports ${shellVersions.join(', ')} only, ` +
        'so the shell will not load it.\n',
    );
  }
}

/**
 * Changes the list of enabled extensions of GNOME Shell; that is what `gnome-extensions enable` does too, but it needs
 * a shell that already knows the extension.
 *
 * @throws {Error} If gsettings fails, e.g. because GNOME Shell is not installed
 */
async function setEnabled(enable) {
  let current;
  try {
    current = await gsettings('get', 'org.gnome.shell', 'enabled-extensions');
  } catch (e) {
    if (e instanceof GsettingsMissingError) {
      process.stderr.write(
        'gsettings is not available, so the extension is not enabled. Enable it with `gnome-extensions enable`.\n',
      );
      return;
    }
    throw e;
  }
  const list = [...current.matchAll(/'([^']*)'/g)].map((m) => m[1]).filter((id) => id !== uuid);
  if (enable) {
    list.push(uuid);
  }
  await gsettings('set', 'org.gnome.shell', 'enabled-extensions', `[${list.map((id) => `'${id}'`).join(', ')}]`);
  log(enable ? 'Enabled the extension.' : 'Disabled the extension.');
  if (enable && (await gsettings('get', 'org.gnome.shell', 'disable-user-extensions')) === 'true') {
    process.stderr.write(
      'Warning: GNOME Shell has user extensions disabled, so it will not load this one. ' +
        'Turn them on with `gsettings set org.gnome.shell disable-user-extensions false`.\n',
    );
  }
}
