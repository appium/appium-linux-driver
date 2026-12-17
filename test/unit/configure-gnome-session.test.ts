import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';
import {promisify} from 'node:util';

import {getModuleRoot} from '../../lib/utils/index.js';

const exec = promisify(execFile);
const SCRIPT = path.join(getModuleRoot(), 'scripts', 'configure-gnome-session.mjs');

describe('configure-gnome-session script', {skip: process.platform === 'win32'}, () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'gsettings-'));
    // A gsettings that records its arguments; `get` answers with a value
    const fake = path.join(dir, 'gsettings');
    await writeFile(fake, `#!/bin/sh\necho "$@" >> "${dir}/calls"\n[ "$1" = get ] && echo true\nexit 0\n`);
    await chmod(fake, 0o755);
  });

  afterEach(async () => {
    await rm(dir, {recursive: true, force: true});
  });

  const run = async (searchPath: string, ...args: string[]) =>
    await exec(process.execPath, [SCRIPT, ...args], {env: {PATH: searchPath}});
  const readCalls = async () => (await readFile(path.join(dir, 'calls'), 'utf8')).trim().split('\n');

  it('switches off the hot corners and the animations', async () => {
    await run(dir);
    assert.deepEqual(
      (await readCalls()).filter((c) => c.startsWith('set')),
      [
        'set org.gnome.desktop.interface enable-hot-corners false',
        'set org.gnome.desktop.interface enable-animations false',
      ],
    );
  });

  it('gives the settings their defaults back with --restore', async () => {
    await run(dir, '--restore');
    assert.deepEqual(
      (await readCalls()).filter((c) => c.startsWith('reset')),
      ['reset org.gnome.desktop.interface enable-hot-corners', 'reset org.gnome.desktop.interface enable-animations'],
    );
  });

  it('refuses an unknown option, and says when gsettings is missing', async () => {
    await assert.rejects(run(dir, '--nope'), /Unknown option '--nope'/);
    await assert.rejects(run(''), /gsettings is not available/);
  });
});
