import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {getModuleRoot} from '../../lib/utils/index.js';

const SCRIPT = path.join(getModuleRoot(), 'scripts', 'install.mjs');
const PLATFORM = `${process.platform}-${process.arch}`;
const WORKING_HELPER = `#!/bin/sh\nread -r _line\necho '{"id":1,"result":{"protocol":1,"version":"0.0.0"}}'\n`;

describe('install script', {skip: process.platform !== 'linux'}, () => {
  let root: string;
  let emptyPath: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'install-'));
    mkdirSync(path.join(root, 'scripts'));
    copyFileSync(SCRIPT, path.join(root, 'scripts', 'install.mjs'));
    emptyPath = mkdtempSync(path.join(os.tmpdir(), 'nopath-'));
  });

  afterEach(() => {
    rmSync(root, {recursive: true, force: true});
    rmSync(emptyPath, {recursive: true, force: true});
  });

  const run = (env: Record<string, string> = {}) =>
    // an empty PATH hides cargo, so nothing is ever built by the tests
    spawnSync(process.execPath, [path.join(root, 'scripts', 'install.mjs')], {
      encoding: 'utf8',
      env: {PATH: emptyPath, ...env},
    });

  const addPrebuilt = (content: string) => {
    const dir = path.join(root, 'prebuilds', PLATFORM);
    mkdirSync(dir, {recursive: true});
    const file = path.join(dir, 'appium-linux-helper');
    writeFileSync(file, content);
    chmodSync(file, 0o644); // the install script restores the executable bit
  };

  const addPrebuiltStreamer = (content: string) => {
    const dir = path.join(root, 'prebuilds', PLATFORM);
    mkdirSync(dir, {recursive: true});
    const file = path.join(dir, 'appium-linux-streamer');
    writeFileSync(file, content);
    chmodSync(file, 0o644);
  };

  it('keeps a prebuilt streamer that runs, and says nothing of a missing one', () => {
    addPrebuilt(WORKING_HELPER);
    assert.equal(run().stderr, '');
    addPrebuiltStreamer(WORKING_HELPER);
    assert.equal(run().stderr, '');
  });

  it('tells, but does not fail, when the prebuilt streamer does not run and it cannot be built', () => {
    addPrebuilt(WORKING_HELPER);
    addPrebuiltStreamer('not an executable');
    const result = run();
    assert.equal(result.status, 0);
    assert.match(result.stderr, /the streamer does not run on this host/);
    assert.match(result.stderr, /screenshots instead/);
  });

  it('leaves the streamer alone when the user supplies it', () => {
    addPrebuilt(WORKING_HELPER);
    addPrebuiltStreamer('not an executable');
    assert.equal(run({APPIUM_LINUX_STREAMER: '/x'}).stderr, '');
  });

  it('keeps a prebuilt helper that runs', () => {
    addPrebuilt(WORKING_HELPER);
    const result = run();
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
  });

  it('warns, but does not fail, when the prebuilt helper does not run and cargo is missing', () => {
    addPrebuilt('not an executable');
    const result = run();
    assert.equal(result.status, 0);
    assert.match(result.stderr, /does not run on this host/);
    assert.match(result.stderr, /cargo \(Rust 1\.89 or newer\) was not found/);
  });

  it('says so when there is no prebuilt helper for the platform', () => {
    const result = run();
    assert.equal(result.status, 0);
    assert.match(result.stderr, /no prebuilt helper for/);
  });

  it('does nothing when the helper is provided by the user or the build is skipped', () => {
    for (const env of [{APPIUM_LINUX_HELPER: '/x'}, {APPIUM_LINUX_SKIP_HELPER_BUILD: '1'}] as Record<
      string,
      string
    >[]) {
      const result = run(env);
      assert.equal(result.status, 0);
      assert.equal(result.stderr, '');
    }
  });

  it('does nothing in a git checkout', () => {
    mkdirSync(path.join(root, '.git'));
    assert.equal(run().stderr, '');
  });
});
