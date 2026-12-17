import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {chmod, mkdtemp, readFile, rm, stat, writeFile, mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';
import {promisify} from 'node:util';

import {getModuleRoot} from '../../lib/utils/index.js';

const exec = promisify(execFile);
const ROOT = getModuleRoot();
const EXTENSION = path.join(ROOT, 'native', 'shell-extension');
const {uuid} = JSON.parse(await readFile(path.join(EXTENSION, 'metadata.json'), 'utf8'));
const OTHER = 'other@example.org';

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

const exists = async (file: string) =>
  await stat(file).then(
    () => true,
    () => false,
  );

describe('install-gnome-extension and uninstall-gnome-extension scripts', () => {
  let dir: string;
  let extensions: string;
  let bin: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'extensions-'));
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

  /** A program on the PATH of the scripts; `$DIR` is the directory of the test */
  const writeStub = async (name: string, body: string) => {
    const file = path.join(bin, name);
    await writeFile(file, `#!/bin/sh\nDIR="${dir}"\n${body}\n`);
    await chmod(file, 0o755);
  };
  /** The list that the gsettings stub answers with */
  const setEnabledExtensions = async (ids: string[]) =>
    await writeFile(path.join(dir, 'enabled'), `[${ids.map((id) => `'${id}'`).join(', ')}]`);
  const getEnabledExtensions = async (): Promise<string[]> =>
    [...(await readFile(path.join(dir, 'enabled'), 'utf8')).matchAll(/'([^']*)'/g)].map((m) => m[1]);

  const run = async (name: 'install' | 'uninstall', ...args: string[]): Promise<Result> => {
    const script = path.join(ROOT, 'scripts', `${name}-gnome-extension.mjs`);
    try {
      return {code: 0, ...(await exec(process.execPath, [script, ...args], {env: {PATH: bin}}))};
    } catch (e) {
      const {code, stdout, stderr} = e as {code: number; stdout: string; stderr: string};
      return {code, stdout, stderr};
    }
  };

  it('copies the extension to the directory and replaces an older copy', async () => {
    const target = path.join(extensions, uuid);
    assert.equal((await run('install', '--dir', extensions, '--files-only')).code, 0);
    assert.equal(
      await readFile(path.join(target, 'extension.js'), 'utf8'),
      await readFile(path.join(EXTENSION, 'extension.js'), 'utf8'),
    );
    await writeFile(path.join(target, 'stale.js'), 'old');
    assert.equal((await run('install', '--dir', extensions, '--files-only')).code, 0);
    assert.ok(!(await exists(path.join(target, 'stale.js'))), 'a file of the older copy is still there');
    assert.ok(await exists(path.join(target, 'metadata.json')));
  });

  it('removes it again', async () => {
    await run('install', '--dir', extensions, '--files-only');
    assert.equal((await run('uninstall', '--dir', extensions, '--files-only')).code, 0);
    assert.ok(!(await exists(path.join(extensions, uuid))));
  });

  it('adds the extension to the enabled ones once, keeps the others, and takes it out again', async () => {
    await run('install', '--dir', extensions);
    await run('install', '--dir', extensions);
    assert.deepEqual(await getEnabledExtensions(), [OTHER, uuid]);
    await run('uninstall', '--dir', extensions);
    assert.deepEqual(await getEnabledExtensions(), [OTHER]);
  });

  it('leaves the enabled extensions alone with --files-only', async () => {
    await run('install', '--dir', extensions, '--files-only');
    assert.deepEqual(await getEnabledExtensions(), [OTHER]);
  });

  it('warns when the shell is of a version that the extension does not support', async () => {
    const supported = await run('install', '--dir', extensions, '--files-only');
    assert.equal(supported.stderr, '');
    await writeStub('gnome-shell', 'echo "GNOME Shell 49.2"');
    const other = await run('install', '--dir', extensions, '--files-only');
    assert.equal(other.code, 0);
    assert.match(other.stderr, /GNOME Shell 49.*supports 50 only/);
  });

  it('refuses unknown options, a missing value and stray arguments, naming the script that was run', async () => {
    assert.match((await run('install', '--nope')).stderr, /install-gnome-extension: .*Unknown option '--nope'/);
    assert.match((await run('uninstall', '--dir')).stderr, /uninstall-gnome-extension: .*argument missing/);
    assert.match((await run('install', 'stray')).stderr, /Unexpected argument 'stray'/);
    assert.equal((await run('install', '--nope')).code, 1);
  });
});

/** Answers `get` with the file `enabled` and writes the value of `set` to it; only builtins, the PATH is just the stubs */
const GSETTINGS = `
case "$1" in
  get) read -r line < "$DIR/enabled"; echo "$line" ;;
  set) printf '%s' "$4" > "$DIR/enabled" ;;
esac
`;
