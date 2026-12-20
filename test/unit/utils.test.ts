import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';

import {
  getModuleRoot,
  getProcessGroup,
  getProcessStartTime,
  isProcessAlive,
  isProcessGroupAlive,
  isRunningExecutable,
  isSameOrDescendant,
  listProcessGroup,
  readInterpreter,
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
      assert.equal(await isRunningExecutable(process.pid, executable, null), true);
      assert.equal(await isRunningExecutable(process.pid, '/bin/definitely-not-this', null), false);
      assert.equal(await isRunningExecutable(2 ** 30, executable, null), false);
    });

    it('recognises an executable that was replaced after the process started', async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'replaced-'));
      const copy = path.join(dir, 'node-copy');
      copyFileSync(process.execPath, copy, constants.COPYFILE_FICLONE);
      chmodSync(copy, 0o755);
      const real = realpathSync(copy);
      const child = spawn(copy, ['-e', 'setTimeout(() => {}, 30000)'], {stdio: 'ignore'});
      try {
        await new Promise((resolve) => setTimeout(resolve, 300));
        rmSync(copy);
        assert.equal(await isRunningExecutable(child.pid as number, real, null), true);
      } finally {
        child.kill('SIGKILL');
        rmSync(dir, {recursive: true});
      }
    });

    describe('scripts', () => {
      const node = realpathSync(process.execPath);
      const dir = mkdtempSync(path.join(tmpdir(), 'script-'));
      const script = path.join(dir, 'app.js');
      const plain = path.join(dir, 'plain.js');
      const other = path.join(dir, 'other.js');
      const shell = path.join(dir, 'tool.sh');
      let child: ChildProcess;

      before(async () => {
        // `#!node --no-warnings` makes the kernel run `node --no-warnings app.js`
        writeFileSync(script, `#!${node} --no-warnings\nsetTimeout(() => {}, 30000);\n`, {mode: 0o755});
        writeFileSync(plain, 'setTimeout(() => {}, 30000);\n', {mode: 0o755});
        writeFileSync(other, `#!${node}\n`, {mode: 0o755});
        writeFileSync(shell, '#!/bin/sh\n', {mode: 0o755});
        // The script is named relative to the directory that the process runs in, as `cd /srv/app && python3 app.py`
        child = spawn(node, ['--no-warnings', 'app.js'], {cwd: dir, stdio: 'ignore'});
        await new Promise((resolve) => setTimeout(resolve, 300));
      });

      after(() => {
        child.kill('SIGKILL');
        rmSync(dir, {recursive: true});
      });

      const isRunning = async (file: string) =>
        await isRunningExecutable(child.pid as number, realpathSync(file), await readInterpreter(realpathSync(file)));

      it('recognises the script that an interpreter runs, by its path from the process, after the options', async () => {
        assert.equal(await isRunning(script), true);
      });

      it('does not take another script for it, even with the same interpreter', async () => {
        assert.equal(await isRunning(other), false);
      });

      it('does not take a script for another interpreter, which has the same path', async () => {
        // Node skips the line, so the process runs this file with the same path, but the file names the shell
        const same = path.join(dir, 'same.js');
        writeFileSync(same, '#!/bin/sh\nsetTimeout(() => {}, 30000);\n', {mode: 0o755});
        const runner = spawn(node, ['same.js'], {cwd: dir, stdio: 'ignore'});
        try {
          await new Promise((resolve) => setTimeout(resolve, 300));
          const real = realpathSync(same);
          assert.equal(await isRunningExecutable(runner.pid as number, real, '/bin/sh'), false);
          assert.equal(await isRunningExecutable(runner.pid as number, real, node), true);
        } finally {
          runner.kill('SIGKILL');
        }
      });

      it('finds the script by its real path when it is named through a link with a relative target', async () => {
        mkdirSync(path.join(dir, 'lib'));
        mkdirSync(path.join(dir, 'bin'));
        const real = path.join(dir, 'lib', 'tool.js');
        writeFileSync(real, `#!${node}\nsetTimeout(() => {}, 30000);\n`, {mode: 0o755});
        symlinkSync('../lib/tool.js', path.join(dir, 'bin', 'tool'));
        const runner = spawn(node, [path.join(dir, 'bin', 'tool')], {stdio: 'ignore'});
        try {
          await new Promise((resolve) => setTimeout(resolve, 300));
          assert.equal(await isRunningExecutable(runner.pid as number, realpathSync(real), node), true);
        } finally {
          runner.kill('SIGKILL');
        }
      });

      it('takes a file without an interpreter line for a program, which the process is not', async () => {
        assert.equal(await isRunning(plain), false);
      });

      it('does not look for scripts without an interpreter', async () => {
        assert.equal(await isRunningExecutable(child.pid as number, realpathSync(script), null), false);
      });

      it('reads the interpreter of a script, looking through env', async () => {
        assert.equal(await readInterpreter(realpathSync(script)), node);
        assert.equal(await readInterpreter(realpathSync(plain)), null);
        assert.equal(await readInterpreter(path.join(dir, 'missing')), null);
        const env = path.join(dir, 'env.js');
        writeFileSync(env, `#!/usr/bin/env -S ${path.basename(node)} --no-warnings\n`, {mode: 0o755});
        const savedPath = process.env.PATH;
        process.env.PATH = `${path.dirname(node)}${path.delimiter}${savedPath}`;
        try {
          assert.equal(await readInterpreter(realpathSync(env)), node);
        } finally {
          process.env.PATH = savedPath;
        }
      });
    });

    it('tells a group that has a member from one that has none', async () => {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {detached: true, stdio: 'ignore'});
      const pid = child.pid as number;
      try {
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(getProcessGroup(pid), pid);
        assert.equal(isProcessGroupAlive(pid), true);
        assert.deepEqual(listProcessGroup(pid), [pid]);
      } finally {
        child.kill('SIGKILL');
      }
      await new Promise((resolve) => child.once('exit', resolve));
      assert.equal(isProcessGroupAlive(pid), false);
    });

    it('does not count a zombie as alive, nor a group of zombies', {skip: !hasPython()}, async () => {
      // The parent starts a process that leads a group of its own and exits at once, and never waits for it
      const parent = spawn(
        'python3',
        [
          '-c',
          // The Popen is kept: one that is dropped reaps its process if that has exited already, which leaves no zombie
          'import subprocess, time; p = subprocess.Popen(["true"], start_new_session=True); print(p.pid, flush=True); time.sleep(30)',
        ],
        {stdio: ['ignore', 'pipe', 'ignore']},
      );
      try {
        const zombie = Number(
          await new Promise<string>((resolve) =>
            parent.stdout.once('data', (data: Buffer) => resolve(data.toString())),
          ),
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(readFileSync(`/proc/${zombie}/stat`, 'utf8').split(') ')[1][0], 'Z', 'the process is a zombie');
        assert.equal(isProcessAlive(zombie), false);
        assert.equal(isProcessGroupAlive(zombie), false);
        assert.deepEqual(listProcessGroup(zombie), []);
      } finally {
        parent.kill('SIGKILL');
      }
    });

    it('tells a process from a later one with its pid', () => {
      const startTime = getProcessStartTime(process.pid);
      assert.ok(startTime);
      assert.equal(getProcessStartTime(process.pid), startTime);
      assert.equal(getProcessStartTime(2 ** 30), null);
    });

    it('knows the group of a process, and that a group lives while a member does', async () => {
      assert.equal(getProcessGroup(process.pid) !== null, true);
      assert.equal(isProcessGroupAlive(getProcessGroup(process.pid) as number), true);
      assert.equal(isProcessGroupAlive(2 ** 30), false);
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

function hasPython(): boolean {
  return spawnSync('python3', ['--version']).status === 0;
}
