import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {getModuleRoot} from '../../lib/utils/index.js';

const ROOT = getModuleRoot();
const SCRIPT = path.join(ROOT, 'scripts', 'install-gnome-extension.mjs');
const EXTENSION = path.join(ROOT, 'native', 'shell-extension');
const {uuid} = JSON.parse(readFileSync(path.join(EXTENSION, 'metadata.json'), 'utf8'));

describe('install-gnome-extension script', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'extensions-'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], {encoding: 'utf8'});

  it('copies the extension to the directory, replacing an older copy', () => {
    const target = path.join(dir, uuid);
    assert.equal(run('--dir', dir, '--no-enable').status, 0);
    assert.equal(
      readFileSync(path.join(target, 'extension.js'), 'utf8'),
      readFileSync(path.join(EXTENSION, 'extension.js'), 'utf8'),
    );
    assert.ok(existsSync(path.join(target, 'metadata.json')));
    assert.equal(run('--dir', dir, '--no-enable').status, 0);
  });

  it('removes it again', () => {
    run('--dir', dir, '--no-enable');
    const result = run('--dir', dir, '--no-enable', '--uninstall');
    assert.equal(result.status, 0);
    assert.ok(!existsSync(path.join(dir, uuid)));
  });

  it('refuses an unknown option and an option without a value', () => {
    assert.match(run('--nope').stderr, /unknown option --nope/);
    assert.match(run('--dir').stderr, /--dir needs a value/);
  });
});
