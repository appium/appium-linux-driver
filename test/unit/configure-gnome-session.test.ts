import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {getModuleRoot} from '../../lib/utils/index.js';

const SCRIPT = path.join(getModuleRoot(), 'scripts', 'configure-gnome-session.mjs');

describe('configure-gnome-session script', {skip: process.platform === 'win32'}, () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'gsettings-'));
    // A gsettings that records its arguments; `get` answers with a value
    const fake = path.join(dir, 'gsettings');
    writeFileSync(fake, `#!/bin/sh\necho "$@" >> "${dir}/calls"\n[ "$1" = get ] && echo true\nexit 0\n`);
    chmodSync(fake, 0o755);
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {encoding: 'utf8', env: {PATH: dir}});
  const calls = () => readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n');

  it('switches off the hot corners and the animations', () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      calls().filter((c) => c.startsWith('set')),
      [
        'set org.gnome.desktop.interface enable-hot-corners false',
        'set org.gnome.desktop.interface enable-animations false',
      ],
    );
  });

  it('gives the settings their defaults back with --restore', () => {
    assert.equal(run('--restore').status, 0);
    assert.deepEqual(
      calls().filter((c) => c.startsWith('reset')),
      ['reset org.gnome.desktop.interface enable-hot-corners', 'reset org.gnome.desktop.interface enable-animations'],
    );
  });

  it('refuses an unknown option, and says when gsettings is missing', () => {
    assert.match(run('--nope').stderr, /Unknown option '--nope'/);
    const result = spawnSync(process.execPath, [SCRIPT], {encoding: 'utf8', env: {PATH: ''}});
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /gsettings is not available/);
  });
});
