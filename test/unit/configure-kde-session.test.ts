import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';
import {promisify} from 'node:util';

import {fs} from 'appium/support.js';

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

  const makeStreamer = async (where: string) => {
    await mkdir(where, {recursive: true});
    const file = path.join(where, 'appium-linux-streamer');
    await writeFile(file, '#!/bin/sh\n');
    await chmod(file, 0o755);
    return file;
  };

  it('writes a desktop file of its own that asks for the screen cast for the streamer', async () => {
    const streamer = await makeStreamer(path.join(dir, 'streamer'));
    const {stdout} = await run('--helper', helper, '--streamer', streamer);
    const lines = (await readFile(path.join(applications, 'appium-linux-streamer.desktop'), 'utf8')).trim().split('\n');
    assert.ok(lines.includes(`Exec=${await realpath(streamer)}`), lines.join('\n'));
    assert.ok(lines.includes('X-KDE-Wayland-Interfaces=zkde_screencast_unstable_v1'));
    assert.ok(!lines.some((line) => line.startsWith('X-KDE-DBUS-Restricted-Interfaces')));
    assert.match(stdout, /stream the screen through PipeWire/);
    // The helper keeps what it had
    assert.ok((await readDesktopFile()).includes('org_kde_kwin_fake_input'));
  });

  it('says that there is no streamer, and writes no file for one, if none is installed', async () => {
    // A copy of the script, so that the binaries of this checkout (a release build, the prebuilds) are not found
    const scripts = path.join(dir, 'package', 'scripts');
    await cp(path.dirname(SCRIPT), scripts, {recursive: true});
    await symlink(path.join(getModuleRoot(), 'node_modules'), path.join(dir, 'package', 'node_modules'));
    const {stdout} = await exec(
      process.execPath,
      [path.join(scripts, 'configure-kde-session.mjs'), '--dir', applications, '--helper', helper],
      {env: {PATH: process.env.PATH}},
    );
    assert.match(stdout, /There is no streamer/);
    assert.deepEqual(await readdir(applications), ['appium-linux-helper.desktop']);
  });

  it('removes the file of the streamer with the other', async () => {
    const streamer = await makeStreamer(path.join(dir, 'streamer'));
    await run('--helper', helper, '--streamer', streamer);
    await run('--restore');
    assert.deepEqual(await readdir(applications), []);
  });

  it('refuses a streamer that does not exist', async () => {
    await assert.rejects(
      run('--helper', helper, '--streamer', path.join(dir, 'missing')),
      /the streamer .* does not exist/,
    );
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

  it('writes a path with a backslash, a percent sign or a dollar so that KWin reads it back as the path', async () => {
    // KWin unescapes the backslash like KConfig and splits at whitespace and double quotes only
    const odd = await makeHelper(path.join(dir, 'a\\b c%d$e`f'));
    await run('--helper', odd);
    assert.match(await readDesktopFile(), /^Exec="[^"]+a\\\\b c%d\$e`f\/appium-linux-helper"$/m);
    const plain = await makeHelper(path.join(dir, 'x\\y'));
    await run('--helper', plain);
    assert.match(await readDesktopFile(), /^Exec=[^"]+x\\\\y\/appium-linux-helper$/m);
  });

  it('refuses a path that has a double quote or a control character', async () => {
    const quoted = await makeHelper(path.join(dir, 'a"b'));
    await assert.rejects(run('--helper', quoted), /double quote or a control character/);
    assert.equal(await fs.exists(path.join(applications, 'appium-linux-helper.desktop')), false);
  });

  it('changes the directory when it replaces the file, which is what KDE watches', async () => {
    await run('--helper', helper);
    const old = new Date(2000, 0, 1);
    await utimes(applications, old, old);
    await run('--helper', await makeHelper(path.join(dir, 'other')));
    assert.ok((await stat(applications)).mtimeMs > old.getTime() + 1000);
    assert.deepEqual(
      (await readdir(applications)).filter((f) => f.endsWith('.tmp')),
      [],
    );
  });

  it('counts relative paths from the directory of the shell, not from the one that the script runs in', async () => {
    const shell = path.join(dir, 'shell');
    await makeHelper(shell);
    const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'install-dir-'));
    try {
      for (const variable of ['INIT_CWD', 'PWD']) {
        await rm(path.join(shell, 'apps'), {recursive: true, force: true});
        await exec(process.execPath, [SCRIPT, '--dir', 'apps', '--helper', './appium-linux-helper'], {
          cwd: elsewhere,
          env: {PATH: process.env.PATH, [variable]: shell},
        });
        const written = await readFile(path.join(shell, 'apps', 'appium-linux-helper.desktop'), 'utf8');
        assert.ok(written.includes(`Exec=${await realpath(path.join(shell, 'appium-linux-helper'))}\n`), variable);
      }
    } finally {
      await rm(elsewhere, {recursive: true, force: true});
    }
  });

  it('says when the file is already in place, and removes it with --restore', async () => {
    await run('--helper', helper);
    assert.match((await run('--helper', helper)).stdout, /Already in place/);
    assert.match((await run('--restore')).stdout, /Removed/);
    assert.equal(await fs.exists(path.join(applications, 'appium-linux-helper.desktop')), false);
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
