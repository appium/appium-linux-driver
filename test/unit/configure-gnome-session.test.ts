import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';
import {promisify} from 'node:util';

import {getModuleRoot} from '../../lib/utils/index.js';

const exec = promisify(execFile);
const ROOT = getModuleRoot();
const SCRIPT = path.join(ROOT, 'scripts', 'configure-gnome-session.mjs');
const EXTENSION = path.join(ROOT, 'native', 'shell-extension');
const {uuid} = JSON.parse(await readFile(path.join(EXTENSION, 'metadata.json'), 'utf8'));
const OTHER = 'other@example.org';
const SET_HOT_CORNERS = 'set org.gnome.desktop.interface enable-hot-corners false';
const SET_ANIMATIONS = 'set org.gnome.desktop.interface enable-animations false';

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

const hasFile = async (file: string) =>
  await stat(file).then(
    () => true,
    () => false,
  );

describe('configure-gnome-session script', {skip: process.platform === 'win32'}, () => {
  let dir: string;
  let extensions: string;
  let bin: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'gnome-session-'));
    extensions = path.join(dir, 'extensions');
    bin = path.join(dir, 'bin');
    await mkdir(bin);
    await writeStub('gsettings', GSETTINGS);
    await writeStub('gnome-shell', 'echo "GNOME Shell 50.1"');
    await setEnabledExtensions([OTHER]);
  });

  afterEach(async () => {
    await rm(dir, {recursive: true, force: true});
  });

  /** A program on the PATH of the script; `$DIR` is the directory of the test */
  const writeStub = async (name: string, body: string) => {
    const file = path.join(bin, name);
    await writeFile(file, `#!/bin/sh\nDIR="${dir}"\n${body}\n`);
    await chmod(file, 0o755);
  };
  /** The list that the gsettings stub answers with */
  const setEnabledExtensions = async (ids: string[]) =>
    await writeFile(path.join(dir, 'enabled-extensions'), `[${ids.map((id) => `'${id}'`).join(', ')}]`);
  const getEnabledExtensions = async (): Promise<string[]> =>
    [...(await readFile(path.join(dir, 'enabled-extensions'), 'utf8')).matchAll(/'([^']*)'/g)].map((m) => m[1]);
  const readCalls = async (): Promise<string[]> =>
    (await hasFile(path.join(dir, 'calls')))
      ? (await readFile(path.join(dir, 'calls'), 'utf8')).trim().split('\n')
      : [];

  const runScript = async (...args: string[]): Promise<Result> => {
    try {
      return {code: 0, ...(await exec(process.execPath, [SCRIPT, ...args], {env: {PATH: bin}}))};
    } catch (e) {
      const {code, stdout, stderr} = e as {code: number; stdout: string; stderr: string};
      return {code, stdout, stderr};
    }
  };
  const run = async (...args: string[]) => await runScript('--dir', extensions, ...args);

  it('copies the extension to the directory and replaces an older copy', async () => {
    const target = path.join(extensions, uuid);
    assert.equal((await run('--files-only')).code, 0);
    assert.equal(
      await readFile(path.join(target, 'extension.js'), 'utf8'),
      await readFile(path.join(EXTENSION, 'extension.js'), 'utf8'),
    );
    await writeFile(path.join(target, 'stale.js'), 'old');
    assert.equal((await run('--files-only')).code, 0);
    assert.ok(!(await hasFile(path.join(target, 'stale.js'))), 'a file of the older copy is still there');
    assert.ok(await hasFile(path.join(target, 'metadata.json')));
  });

  it('tells what the extension lets any program on the session bus do', async () => {
    const {stdout} = await run('--files-only');
    assert.match(
      stdout,
      /any program on the session bus can read and move windows, take screenshots and read and set the clipboard/,
    );
    assert.ok(!(await run('--restore', '--files-only')).stdout.includes('any program'));
  });

  it('removes the extension again with --restore', async () => {
    await run('--files-only');
    assert.equal((await run('--restore', '--files-only')).code, 0);
    assert.ok(!(await hasFile(path.join(extensions, uuid))));
  });

  it('adds the extension to the enabled ones once, keeps the others, and takes it out again', async () => {
    await run();
    await run();
    assert.deepEqual(await getEnabledExtensions(), [OTHER, uuid]);
    await run('--restore');
    assert.deepEqual(await getEnabledExtensions(), [OTHER]);
  });

  it('switches off the hot corners and the animations, and gives them their defaults back with --restore', async () => {
    await run();
    assert.deepEqual(
      (await readCalls()).filter((c) => c.startsWith('set org.gnome.desktop')),
      [SET_HOT_CORNERS, SET_ANIMATIONS],
    );
    await run('--restore');
    assert.deepEqual(
      (await readCalls()).filter((c) => c.startsWith('reset')),
      ['reset org.gnome.desktop.interface enable-hot-corners', 'reset org.gnome.desktop.interface enable-animations'],
    );
  });

  it('leaves the hot corners and the animations alone with --keep-settings, and every setting with --files-only', async () => {
    await run('--keep-settings');
    assert.ok(!(await readCalls()).some((c) => c.includes('org.gnome.desktop.interface')));
    assert.deepEqual(await getEnabledExtensions(), [OTHER, uuid]);
    await setEnabledExtensions([OTHER]);
    await rm(path.join(dir, 'calls'));
    await run('--files-only');
    assert.deepEqual(await readCalls(), []);
    assert.deepEqual(await getEnabledExtensions(), [OTHER]);
  });

  it('runs the other part when one fails, and exits with an error', async () => {
    await writeFile(path.join(dir, 'no-interface-schema'), '');
    const noSettings = await run();
    assert.equal(noSettings.code, 1);
    assert.match(
      noSettings.stderr,
      /configure-gnome-session: gsettings .* failed: No such schema 'org.gnome.desktop.interface'/,
    );
    assert.deepEqual(await getEnabledExtensions(), [OTHER, uuid]);
    assert.ok(await hasFile(path.join(extensions, uuid, 'metadata.json')));
    assert.match(noSettings.stdout, /Log out and in again/);

    await rm(path.join(dir, 'no-interface-schema'));
    await rm(path.join(extensions), {recursive: true, force: true});
    await writeFile(path.join(dir, 'no-shell-schema'), '');
    const noShell = await run();
    assert.equal(noShell.code, 1);
    assert.match(noShell.stderr, /gsettings .* failed: No such schema 'org.gnome.shell'/);
    assert.ok(await hasFile(path.join(extensions, uuid, 'metadata.json')), 'the files are copied before it is enabled');
    assert.ok(!noShell.stdout.includes('Log out'), 'it asks for a log out although the extension will not load');
    assert.ok((await readCalls()).includes(SET_ANIMATIONS), 'the settings are changed although the extension failed');
  });

  it('restores the extension although the settings fail, and the settings although the extension fails', async () => {
    await run();
    await writeFile(path.join(dir, 'no-interface-schema'), '');
    const restored = await run('--restore');
    assert.equal(restored.code, 1);
    assert.ok(!(await hasFile(path.join(extensions, uuid))));
    assert.deepEqual(await getEnabledExtensions(), [OTHER]);
    await rm(path.join(dir, 'no-interface-schema'));
    await run();
    await writeFile(path.join(dir, 'no-shell-schema'), '');
    assert.equal((await run('--restore')).code, 1);
    assert.ok((await readCalls()).includes('reset org.gnome.desktop.interface enable-hot-corners'));
  });

  it('changes only the settings with --keep-extension, and gives them back without the extension', async () => {
    await run('--keep-extension');
    assert.ok(!(await hasFile(path.join(extensions, uuid))));
    assert.deepEqual(await getEnabledExtensions(), [OTHER]);
    assert.ok((await readCalls()).includes(SET_HOT_CORNERS));
    await run();
    const restored = await run('--restore', '--keep-extension');
    assert.equal(restored.code, 0);
    assert.ok(await hasFile(path.join(extensions, uuid)), 'the extension is gone');
    assert.deepEqual(await getEnabledExtensions(), [OTHER, uuid]);
    assert.ok((await readCalls()).includes('reset org.gnome.desktop.interface enable-animations'));
  });

  it('removes only the extension with --restore --keep-settings', async () => {
    await run();
    await rm(path.join(dir, 'calls'));
    await run('--restore', '--keep-settings');
    assert.ok(!(await readCalls()).some((c) => c.startsWith('reset')));
    assert.ok(!(await hasFile(path.join(extensions, uuid))));
  });

  it('goes on without gsettings, and says so on stderr, where a build log keeps it', async () => {
    await rm(path.join(bin, 'gsettings'));
    const missing = await run();
    assert.equal(missing.code, 0);
    assert.match(missing.stderr, /gsettings is not available, so hot corners and animations are left as they are/);
    assert.match(missing.stderr, /gsettings is not available, so the extension is not enabled/);
  });

  it('warns when the user extensions are disabled in the shell', async () => {
    await writeFile(path.join(dir, 'disable-user-extensions'), 'true');
    const result = await run();
    assert.equal(result.code, 0);
    assert.match(result.stderr, /user extensions disabled/);
  });

  it('warns when the shell is of a version that the extension does not support', async () => {
    const supported = await run('--files-only');
    assert.equal(supported.stderr, '');
    await writeStub('gnome-shell', 'echo "GNOME Shell 48.2"');
    const other = await run('--files-only');
    assert.equal(other.code, 0);
    assert.match(other.stderr, /GNOME Shell 48.*supports 49, 50, 51 only/);
  });

  it('counts a relative --dir from the directory of the shell, not from the one that the script runs in', async () => {
    const shell = path.join(dir, 'shell');
    await mkdir(shell);
    const elsewhere = path.join(dir, 'install-dir');
    await mkdir(elsewhere);
    await exec(process.execPath, [SCRIPT, '--files-only', '--dir', 'ext'], {
      cwd: elsewhere,
      env: {PATH: bin, INIT_CWD: shell},
    });
    assert.ok(await hasFile(path.join(shell, 'ext', uuid, 'metadata.json')));
    assert.ok(!(await hasFile(path.join(elsewhere, 'ext'))));
  });

  it('refuses unknown options, a missing value and stray arguments, naming the script', async () => {
    assert.match((await runScript('--nope')).stderr, /configure-gnome-session: .*Unknown option '--nope'/);
    assert.match((await runScript('--dir')).stderr, /configure-gnome-session: .*argument missing/);
    assert.match((await runScript('stray')).stderr, /Unexpected argument 'stray'/);
    assert.equal((await runScript('--nope')).code, 1);
  });
});

/**
 * Answers `get` with the file named like the key (the default if there is none: on for the hot corners and the
 * animations, off for the rest), writes the value of `set` to it, removes it on `reset`, and records every call; it
 * fails like a host without the schema when the file `no-schema` (any schema), `no-interface-schema` or
 * `no-shell-schema` exists. Only builtins and /bin/rm: the PATH is just the stubs.
 */
const GSETTINGS = `
echo "$@" >> "$DIR/calls"
if [ -e "$DIR/no-schema" ]; then echo "No such schema '$2'" >&2; exit 1; fi
if [ "$2" = org.gnome.desktop.interface ] && [ -e "$DIR/no-interface-schema" ]; then echo "No such schema '$2'" >&2; exit 1; fi
if [ "$2" = org.gnome.shell ] && [ -e "$DIR/no-shell-schema" ]; then echo "No such schema '$2'" >&2; exit 1; fi
case "$1" in
  get)
    if [ -e "$DIR/$3" ]; then read -r line < "$DIR/$3"; echo "$line"
    else case "$3" in enable-hot-corners|enable-animations) echo true ;; *) echo false ;; esac; fi ;;
  set) printf '%s' "$4" > "$DIR/$3" ;;
  reset) /bin/rm -f "$DIR/$3" ;;
esac
`;
