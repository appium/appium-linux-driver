import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {
  getModuleRoot,
  isProcessAlive,
  isRunningExecutable,
  isSameOrDescendant,
  resolveExecutable,
  terminateProcess,
} from '../../lib/utils/index.js';

describe('utils', () => {
  it('finds the module root', () => {
    assert.ok(existsSync(path.join(getModuleRoot(), 'package.json')));
  });

  it("recognises a process as its own and its parent's descendant", {skip: process.platform !== 'linux'}, async () => {
    assert.equal(await isSameOrDescendant(process.pid, process.pid), true);
    assert.equal(await isSameOrDescendant(process.pid, process.ppid), true);
    assert.equal(await isSameOrDescendant(process.ppid, process.pid), false);
  });

  it('gives up on unreadable processes', async () => {
    assert.equal(await isSameOrDescendant(2 ** 30, 12345), false);
  });

  it('resolves a command like the shell, to the real path of an executable file', async () => {
    assert.equal(await resolveExecutable(process.execPath), realpathSync(process.execPath));
    assert.equal(await resolveExecutable(path.basename(process.execPath)), realpathSync(process.execPath));
    assert.equal(await resolveExecutable('/no/such/file'), null);
    assert.equal(await resolveExecutable('no-such-command-here'), null);
    assert.equal(await resolveExecutable(getModuleRoot()), null);
    assert.equal(await resolveExecutable(path.join(getModuleRoot(), 'package.json')), null);
  });

  describe('processes', {skip: process.platform !== 'linux'}, () => {
    it('tells a running process from a gone one', () => {
      assert.equal(isProcessAlive(process.pid), true);
      assert.equal(isProcessAlive(2 ** 30), false);
    });

    it('recognises the executable that a process runs', async () => {
      const executable = realpathSync(process.execPath);
      assert.equal(await isRunningExecutable(process.pid, executable), true);
      assert.equal(await isRunningExecutable(process.pid, '/bin/definitely-not-this'), false);
      assert.equal(await isRunningExecutable(2 ** 30, executable), false);
    });

    it('recognises the script that an interpreter runs', async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'script-'));
      const script = path.join(dir, 'app.js');
      writeFileSync(script, 'setTimeout(() => {}, 30000);\n', {mode: 0o755});
      const child = spawn(process.execPath, [script], {stdio: 'ignore'});
      try {
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(await isRunningExecutable(child.pid as number, realpathSync(script)), true);
        assert.equal(await isRunningExecutable(child.pid as number, '/bin/other-script'), false);
      } finally {
        child.kill('SIGKILL');
        rmSync(dir, {recursive: true});
      }
    });

    it('terminates a process, with SIGKILL for one that ignores SIGTERM', async () => {
      const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000)"], {
        stdio: 'ignore',
      });
      const pid = child.pid as number;
      await new Promise((resolve) => setTimeout(resolve, 300));
      const started = Date.now();
      await terminateProcess(pid, 400);
      await new Promise((resolve) => child.once('exit', resolve));
      assert.equal(isProcessAlive(pid), false);
      assert.ok(Date.now() - started >= 350);
    });
  });
});
