import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';
import {promisify} from 'node:util';

import {getModuleRoot} from '../../lib/utils/index.js';

const exec = promisify(execFile);
const SCRIPT = path.join(getModuleRoot(), 'scripts', 'configure-kde-session.mjs');

describe('configure-kde-session script', {skip: process.platform === 'win32'}, () => {
  let dir: string;
  let applications: string;
  let helper: string;

  const makeHelper = async (where: string) => {
    await mkdir(where, {recursive: true});
    const file = path.join(where, 'appium-linux-helper');
    await writeFile(file, '#!/bin/sh\n');
    await chmod(file, 0o755);
    return file;
  };
  const run = async (...args: string[]) =>
    await exec(process.execPath, [SCRIPT, '--dir', applications, ...args], {env: {PATH: process.env.PATH}});
  const readDesktopFile = async () => await readFile(path.join(applications, 'appium-linux-helper.desktop'), 'utf8');

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kde-session-'));
    applications = path.join(dir, 'applications');
    helper = await makeHelper(dir);
  });

  afterEach(async () => {
    await rm(dir, {recursive: true, force: true});
  });

  it('writes a desktop file that asks for screenshots and fake input for the helper', async () => {
    await run('--helper', helper);
    const lines = (await readDesktopFile()).trim().split('\n');
    assert.ok(lines.includes(`Exec=${await realpath(helper)}`), lines.join('\n'));
    assert.ok(lines.includes('X-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2'));
    assert.ok(lines.includes('X-KDE-Wayland-Interfaces=org_kde_kwin_fake_input'));
    assert.ok(lines.includes('NoDisplay=true'));
  });

  it('names the resolved path of the helper, which is what KWin compares', async () => {
    const link = path.join(dir, 'link');
    await symlink(helper, link);
    await run('--helper', link);
    assert.ok((await readDesktopFile()).includes(`Exec=${await realpath(helper)}\n`));
  });

  it('quotes a path with a space', async () => {
    await run('--helper', await makeHelper(path.join(dir, 'my dir')));
    assert.match(await readDesktopFile(), /^Exec="[^"]+my dir\/appium-linux-helper"$/m);
  });

  it('says when the file is already in place, and removes it with --restore', async () => {
    await run('--helper', helper);
    assert.match((await run('--helper', helper)).stdout, /Already in place/);
    assert.match((await run('--restore')).stdout, /Removed/);
    assert.equal(existsSync(path.join(applications, 'appium-linux-helper.desktop')), false);
    // Nothing to remove is not an error
    await run('--restore');
  });

  it('takes the helper from APPIUM_LINUX_HELPER', async () => {
    await exec(process.execPath, [SCRIPT, '--dir', applications], {
      env: {PATH: process.env.PATH, APPIUM_LINUX_HELPER: helper},
    });
    assert.ok((await readDesktopFile()).includes(`Exec=${await realpath(helper)}\n`));
  });

  it('refuses a helper that does not exist, and an unknown option', async () => {
    await assert.rejects(run('--helper', path.join(dir, 'missing')), /the helper .* does not exist/);
    await assert.rejects(run('--nope'), /Unknown option '--nope'/);
  });
});
