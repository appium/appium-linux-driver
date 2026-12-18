import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {Probe} from '../../lib/doctor/probe.js';
import {
  OptionalChannelsCheck,
  OptionalCompositorCheck,
  OptionalGnomeExtensionCheck,
  OptionalGnomeSessionCheck,
  OptionalSessionEnvironmentCheck,
  parseGnomeShellVersion,
  parseKWinVersion,
} from '../../lib/doctor/session-checks.js';
import {HelperRequestError} from '../../lib/helper/client.js';
import {ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';

interface Host {
  env?: NodeJS.ProcessEnv;
  commands?: Record<string, string>;
  files?: Record<string, string>;
  directories?: string[];
}

/** A host that has only what the test gives it */
function createProbe({env = {}, commands = {}, files = {}, directories = []}: Host): Probe {
  return {
    env,
    run: async (command, args) => commands[[command, ...args].join(' ')] ?? null,
    readText: async (path) => files[path] ?? null,
    isWritableDirectory: async (path) => directories.includes(path),
    exists: async (path) => directories.includes(path) || path in files,
  };
}

describe('doctor session checks', () => {
  describe('versions', () => {
    it('reads the versions that the compositors print', () => {
      assert.equal(parseGnomeShellVersion('GNOME Shell 50.1'), 50);
      assert.equal(parseGnomeShellVersion('something else'), null);
      assert.deepEqual(parseKWinVersion('kwin 6.5.2'), [6, 5]);
      assert.equal(parseKWinVersion(undefined), null);
    });
  });

  describe('OptionalSessionEnvironmentCheck', () => {
    it('passes with a writable runtime directory and the session bus', async () => {
      const probe = createProbe({
        env: {XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus'},
        directories: ['/run/user/1000'],
      });
      assert.equal((await new OptionalSessionEnvironmentCheck(probe).diagnose()).ok, true);
    });

    it('finds the bus of a systemd session by its place when the variable is not set', async () => {
      const probe = createProbe({
        env: {XDG_RUNTIME_DIR: '/run/user/1000'},
        directories: ['/run/user/1000', '/run/user/1000/bus'],
      });
      assert.equal((await new OptionalSessionEnvironmentCheck(probe).diagnose()).ok, true);
    });

    it('names each thing that is missing', async () => {
      const result = await new OptionalSessionEnvironmentCheck(createProbe({})).diagnose();
      assert.equal(result.ok, false);
      assert.match(result.message, /XDG_RUNTIME_DIR is not set/);
      assert.match(result.message, /DBUS_SESSION_BUS_ADDRESS is not set/);
    });

    it('fails for a runtime directory that is not writable', async () => {
      const probe = createProbe({env: {XDG_RUNTIME_DIR: '/run/user/0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x'}});
      assert.match(
        (await new OptionalSessionEnvironmentCheck(probe).diagnose()).message,
        /not a directory that you may write to/,
      );
    });
  });

  describe('OptionalCompositorCheck', () => {
    const check = (host: Host) => new OptionalCompositorCheck(createProbe(host)).diagnose();

    it('accepts GNOME Shell 50 and KWin 6.6', async () => {
      const gnome = await check({
        env: {XDG_CURRENT_DESKTOP: 'GNOME'},
        commands: {'gnome-shell --version': 'GNOME Shell 50.1'},
      });
      assert.deepEqual([gnome.ok, gnome.message], [true, 'GNOME Shell 50']);
      const kde = await check({env: {XDG_CURRENT_DESKTOP: 'KDE'}, commands: {'kwin_wayland --version': 'kwin 6.6.1'}});
      assert.deepEqual([kde.ok, kde.message], [true, 'KWin 6.6 (types any character)']);
    });

    it('says what an older KWin cannot type', async () => {
      const result = await check({
        env: {XDG_CURRENT_DESKTOP: 'KDE'},
        commands: {'kwin_wayland --version': 'kwin 6.5.2'},
      });
      assert.match(result.message, /only the characters of the layout/);
    });

    it('fails for a GNOME that the extension does not support, or one without libei', async () => {
      const other = await check({
        env: {XDG_CURRENT_DESKTOP: 'GNOME'},
        commands: {'gnome-shell --version': 'GNOME Shell 49.2'},
      });
      assert.equal(other.ok, false);
      assert.match(other.message, /supports only 50/);
      const old = await check({
        env: {XDG_CURRENT_DESKTOP: 'GNOME'},
        commands: {'gnome-shell --version': 'GNOME Shell 44.0'},
      });
      assert.match(old.message, /input needs 45/);
    });

    it('looks for both when the session has no desktop name', async () => {
      const result = await check({commands: {'kwin_wayland --version': 'kwin 6.6.0'}});
      assert.equal(result.ok, true);
      assert.match(result.message, /KWin 6.6/);
    });

    it('fails when no compositor is installed', async () => {
      const result = await check({env: {XDG_CURRENT_DESKTOP: 'XFCE'}});
      assert.equal(result.ok, false);
      assert.match(result.message, /No supported compositor/);
    });
  });

  describe('OptionalChannelsCheck', () => {
    const helper = (answers: Record<string, unknown>) => {
      const stopped: string[] = [];
      return {
        stopped,
        start: () => ({
          request: async <T>(method: string): Promise<T> => {
            const answer = answers[method];
            if (answer instanceof Error) {
              throw answer;
            }
            return answer as T;
          },
          stop: async () => void stopped.push('stopped'),
        }),
      };
    };
    const working = {
      'input.info': {backend: 'libei'},
      'window.list': {backend: 'mutter', windows: []},
      'capture.screenshot': {backend: 'mutter', png: ''},
      'clipboard.getText': {backend: 'mutter', text: ''},
    };

    it('lists the backends of the channels that work, and stops the helper', async () => {
      const {start, stopped} = helper(working);
      const result = await new OptionalChannelsCheck(createProbe({}), start).diagnose();
      assert.deepEqual(
        [result.ok, result.message],
        [true, 'Working: input (libei), windows (mutter), screenshots (mutter), clipboard (mutter)'],
      );
      assert.equal(stopped.length, 1);
    });

    it('reports the reason of each channel that does not', async () => {
      const unavailable = new HelperRequestError('the extension is not enabled', ERROR_UNAVAILABLE);
      const {start} = helper({...working, 'window.list': unavailable, 'capture.screenshot': unavailable});
      const result = await new OptionalChannelsCheck(createProbe({}), start).diagnose();
      assert.equal(result.ok, false);
      assert.match(result.message, /Working: input \(libei\), clipboard \(mutter\)/);
      assert.match(result.message, /windows: the extension is not enabled; screenshots: the extension is not enabled/);
    });

    it('is skipped without a helper', async () => {
      const result = await new OptionalChannelsCheck(createProbe({}), () => null).diagnose();
      assert.deepEqual([result.ok, result.message], [true, 'Skipped: there is no native helper to ask']);
    });
  });

  describe('OptionalGnomeExtensionCheck', () => {
    const env = {XDG_CURRENT_DESKTOP: 'GNOME', XDG_DATA_HOME: '/data'};
    const installed = '/data/gnome-shell/extensions/windows@linux-driver.appium.io/extension.js';
    const bundled = '/bundle/extension.js';
    const enabled = {'gsettings get org.gnome.shell enabled-extensions': "['windows@linux-driver.appium.io']"};
    const check = (host: Host) => new OptionalGnomeExtensionCheck(createProbe(host), '/bundle').diagnose();

    it('passes when it is installed, current and enabled', async () => {
      const result = await check({env, files: {[installed]: 'v2', [bundled]: 'v2'}, commands: enabled});
      assert.match(result.message, /installed and enabled/);
      assert.equal(result.ok, true);
    });

    it('fails when it is not installed', async () => {
      assert.match((await check({env})).message, /not installed/);
    });

    it('fails when the installed one differs from the bundled one', async () => {
      const result = await check({env, files: {[installed]: 'v1', [bundled]: 'v2'}, commands: enabled});
      assert.equal(result.ok, false);
      assert.match(result.message, /older than the one of the driver/);
    });

    it('fails when it is not enabled or user extensions are off', async () => {
      const files = {[installed]: 'v2', [bundled]: 'v2'};
      const off = await check({env, files, commands: {'gsettings get org.gnome.shell enabled-extensions': '@as []'}});
      assert.match(off.message, /not enabled/);
      const disabled = await check({
        env,
        files,
        commands: {...enabled, 'gsettings get org.gnome.shell disable-user-extensions': 'true'},
      });
      assert.match(disabled.message, /user extensions disabled/);
    });

    it('is skipped outside GNOME', async () => {
      assert.match((await check({env: {XDG_CURRENT_DESKTOP: 'KDE'}})).message, /Skipped/);
    });

    it('takes a session without a desktop name for GNOME when GNOME Shell is installed', async () => {
      const bare = {XDG_DATA_HOME: '/data'};
      assert.match((await check({env: bare})).message, /Skipped/);
      const result = await check({env: bare, commands: {'gnome-shell --version': 'GNOME Shell 50.1'}});
      assert.match(result.message, /not installed/);
    });
  });

  describe('OptionalGnomeSessionCheck', () => {
    const corners = 'gsettings get org.gnome.desktop.interface enable-hot-corners';
    const animations = 'gsettings get org.gnome.desktop.interface enable-animations';
    const check = (commands: Record<string, string>) =>
      new OptionalGnomeSessionCheck(createProbe({env: {XDG_CURRENT_DESKTOP: 'GNOME'}, commands})).diagnose();

    it('reports the settings and tells how to switch them off', async () => {
      const result = await check({[corners]: 'true', [animations]: 'false'});
      assert.equal(result.ok, true);
      assert.match(result.message, /Hot corners: on; animations: off.*configure-gnome-session/);
    });

    it('has nothing to add when both are off', async () => {
      const result = await check({[corners]: 'false', [animations]: 'false'});
      assert.equal(result.message, 'Hot corners: off; animations: off');
    });
  });
});
