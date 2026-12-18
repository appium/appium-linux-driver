import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {parseDesktopEntry, parseExecProgram} from '../../lib/doctor/desktop-file.js';
import type {Probe} from '../../lib/doctor/probe.js';
import * as sessionChecks from '../../lib/doctor/session-checks.js';
import {
  OptionalCompositorCheck,
  OptionalEnvironmentCheck,
  OptionalGnomeExtensionCheck,
  OptionalGnomeSessionCheck,
  OptionalKdeAuthorizationCheck,
  OptionalSessionChannelsCheck,
} from '../../lib/doctor/session-checks.js';
import {
  isSameOrNewer,
  parseGnomeShellVersion,
  parseKWinVersion,
  parseShellVersions,
} from '../../lib/doctor/versions.js';
import {HelperRequestError} from '../../lib/helper/client.js';
import {ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';

interface Host {
  env?: NodeJS.ProcessEnv;
  commands?: Record<string, string>;
  files?: Record<string, string>;
  directories?: string[];
  /** Links to files of `files`, by the real path they resolve to */
  links?: Record<string, string>;
}

const METADATA = {'/bundle/metadata.json': JSON.stringify({'shell-version': ['50']})};

/** A host that has only what the test gives it */
function createProbe({env = {}, commands = {}, files = {}, directories = [], links = {}}: Host): Probe {
  return {
    env,
    uid: '1000',
    run: async (command, args) => commands[[command, ...args].join(' ')] ?? null,
    readText: async (path) => files[path] ?? null,
    isWritableDirectory: async (path) => directories.includes(path),
    exists: async (path) => directories.includes(path) || path in files,
    resolveRealPath: async (path) => links[path] ?? (directories.includes(path) || path in files ? path : null),
    findDesktopFiles: async (directory) =>
      Object.keys(files).filter((file) => file.startsWith(`${directory}/`) && file.endsWith('.desktop')),
  };
}

describe('doctor session checks', () => {
  it('runs in the order that explains the result before it shows it: the channels come last', () => {
    const names = Object.values(sessionChecks)
      .filter((x) => typeof (x as {diagnose?: unknown})?.diagnose === 'function')
      .map((x) => x.constructor.name);
    assert.deepEqual(names, [
      'OptionalCompositorCheck',
      'OptionalEnvironmentCheck',
      'OptionalGnomeExtensionCheck',
      'OptionalGnomeSessionCheck',
      'OptionalKdeAuthorizationCheck',
      'OptionalSessionChannelsCheck',
    ]);
  });

  describe('versions', () => {
    it('reads the versions that the compositors print', () => {
      assert.equal(parseGnomeShellVersion('GNOME Shell 50.1'), 50);
      assert.equal(parseGnomeShellVersion('something else'), null);
      assert.deepEqual(parseKWinVersion('kwin 6.5.2'), [6, 5, 2]);
      assert.deepEqual(parseKWinVersion('kwin 6.6'), [6, 6, 0]);
      assert.equal(parseKWinVersion(null), null);
      assert.deepEqual(parseShellVersions('{"shell-version": ["50", "51"]}'), [50, 51]);
      assert.equal(parseShellVersions('not json'), null);
      assert.equal(parseShellVersions(null), null);
    });

    it('compares versions part by part, and the same version is not older', () => {
      assert.equal(isSameOrNewer([6, 5, 90], [6, 5, 90]), true);
      assert.equal(isSameOrNewer([6, 5, 89], [6, 5, 90]), false);
      assert.equal(isSameOrNewer([6, 6, 0], [6, 5, 90]), true);
      assert.equal(isSameOrNewer([7, 0, 0], [6, 5, 90]), true);
    });
  });

  describe('OptionalEnvironmentCheck', () => {
    it('passes with a writable runtime directory and the session bus', async () => {
      const probe = createProbe({
        env: {XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus'},
        directories: ['/run/user/1000'],
      });
      assert.equal((await new OptionalEnvironmentCheck(probe).diagnose()).ok, true);
    });

    it('finds the bus of a systemd session by its place when the variable is not set', async () => {
      const probe = createProbe({
        env: {XDG_RUNTIME_DIR: '/run/user/1000'},
        directories: ['/run/user/1000', '/run/user/1000/bus'],
      });
      assert.equal((await new OptionalEnvironmentCheck(probe).diagnose()).ok, true);
    });

    it('names each thing that is missing', async () => {
      const result = await new OptionalEnvironmentCheck(createProbe({})).diagnose();
      assert.equal(result.ok, false);
      assert.match(result.message, /XDG_RUNTIME_DIR is not set/);
      assert.match(result.message, /DBUS_SESSION_BUS_ADDRESS is not set/);
    });

    it('fails for a runtime directory that is not writable', async () => {
      const probe = createProbe({env: {XDG_RUNTIME_DIR: '/run/user/0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x'}});
      const result = await new OptionalEnvironmentCheck(probe).diagnose();
      assert.match(result.message, /not a directory that you may write to/);
    });
  });

  describe('OptionalCompositorCheck', () => {
    const runCheck = (host: Host) =>
      new OptionalCompositorCheck(createProbe({...host, files: {...METADATA, ...host.files}}), '/bundle').diagnose();

    it('accepts the GNOME Shell that the extension lists and KWin 6.6', async () => {
      const gnome = await runCheck({
        env: {XDG_CURRENT_DESKTOP: 'GNOME'},
        commands: {'gnome-shell --version': 'GNOME Shell 50.1'},
      });
      assert.deepEqual([gnome.ok, gnome.message], [true, 'GNOME Shell 50']);
      const kde = await runCheck({
        env: {XDG_CURRENT_DESKTOP: 'KDE'},
        commands: {'kwin_wayland --version': 'kwin 6.6.1'},
      });
      assert.deepEqual([kde.ok, kde.message], [true, 'KWin 6.6.1 (types any character)']);
    });

    it('takes the versions of the extension from its metadata', async () => {
      const result = await runCheck({
        env: {XDG_CURRENT_DESKTOP: 'GNOME'},
        commands: {'gnome-shell --version': 'GNOME Shell 51.0'},
        files: {'/bundle/metadata.json': JSON.stringify({'shell-version': ['50', '51']})},
      });
      assert.equal(result.ok, true);
    });

    it('says what an older KWin cannot type, and counts the betas of 6.6 as 6.6', async () => {
      const readTyping = async (version: string) =>
        (await runCheck({env: {XDG_CURRENT_DESKTOP: 'KDE'}, commands: {'kwin_wayland --version': `kwin ${version}`}}))
          .message;
      assert.match(await readTyping('6.4.5'), /only the characters of the US layout/);
      assert.match(await readTyping('6.5.0'), /only the characters of the layout/);
      assert.match(await readTyping('6.5.2'), /only the characters of the layout/);
      assert.match(await readTyping('6.5.89'), /only the characters of the layout/);
      assert.match(await readTyping('6.5.90'), /any character/);
      assert.match(await readTyping('6.6.0'), /any character/);
      assert.match(await readTyping('7.0.0'), /any character/);
    });

    it('fails for a KWin before 6', async () => {
      const result = await runCheck({
        env: {XDG_CURRENT_DESKTOP: 'KDE'},
        commands: {'kwin_wayland --version': 'kwin 5.27.0'},
      });
      assert.equal(result.ok, false);
      assert.match(result.message, /needs KWin 6/);
    });

    it('fails for a GNOME that the extension does not list, or one without libei', async () => {
      const other = await runCheck({
        env: {XDG_CURRENT_DESKTOP: 'GNOME'},
        commands: {'gnome-shell --version': 'GNOME Shell 49.2'},
      });
      assert.equal(other.ok, false);
      assert.match(other.message, /lists only 50/);
      assert.match(other.message, /installed programs/);
      const old = await runCheck({
        env: {XDG_CURRENT_DESKTOP: 'GNOME'},
        commands: {'gnome-shell --version': 'GNOME Shell 44.0'},
      });
      assert.match(old.message, /input needs 45/);
    });

    it('looks for both when the session has no desktop name', async () => {
      const result = await runCheck({commands: {'kwin_wayland --version': 'kwin 6.6.0'}});
      assert.equal(result.ok, true);
      assert.match(result.message, /KWin 6.6/);
    });

    it('fails when no compositor is installed, without a dangling colon for a desktop that it does not look for', async () => {
      const result = await runCheck({env: {XDG_CURRENT_DESKTOP: 'XFCE'}});
      assert.equal(result.ok, false);
      assert.match(result.message, /^No supported compositor was found for the desktop 'XFCE'\. The driver needs/);
    });
  });

  describe('OptionalSessionChannelsCheck', () => {
    interface Answers {
      [method: string]: unknown;
    }
    const createHelper = (answers: Answers, hang: string[] = []) => {
      const state = {running: true, stops: 0};
      return {
        state,
        start: () => ({
          get running() {
            return state.running;
          },
          request: async <T>(method: string): Promise<T> => {
            if (hang.includes(method)) {
              return await new Promise<T>(() => {});
            }
            const answer = answers[method];
            if (answer instanceof Error) {
              throw answer;
            }
            return answer as T;
          },
          stop: async () => {
            state.running = false;
            state.stops++;
          },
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
      const {start, state} = createHelper(working);
      const result = await new OptionalSessionChannelsCheck(createProbe({}), start).diagnose();
      assert.deepEqual(
        [result.ok, result.message],
        [true, 'Working: input (libei), windows (mutter), screenshots (mutter), clipboard (mutter)'],
      );
      assert.ok(state.stops >= 1);
    });

    it('reports the reason of each channel that does not', async () => {
      const unavailable = new HelperRequestError('the extension is not enabled', ERROR_UNAVAILABLE);
      const {start} = createHelper({...working, 'window.list': unavailable, 'capture.screenshot': unavailable});
      const result = await new OptionalSessionChannelsCheck(createProbe({}), start).diagnose();
      assert.equal(result.ok, false);
      assert.match(result.message, /Working: input \(libei\), clipboard \(mutter\)/);
      assert.match(result.message, /windows: the extension is not enabled; screenshots: the extension is not enabled/);
    });

    it('stops at a request that does not answer and does not blame the others for it', async () => {
      const {start} = createHelper(working, ['window.list']);
      const result = await new OptionalSessionChannelsCheck(createProbe({}), start, 50).diagnose();
      assert.equal(result.ok, false);
      assert.match(result.message, /Working: input \(libei\)\./);
      assert.match(result.message, /windows: no answer in 0\.05 s/);
      assert.match(result.message, /Not checked, since the helper stopped: screenshots, clipboard/);
      assert.doesNotMatch(result.message.split('. Not checked')[0], /screenshots/);
    });

    it('says that a helper that did not start is the problem', async () => {
      const dead = {running: false, request: async <T>() => ({}) as T, stop: async () => {}};
      const result = await new OptionalSessionChannelsCheck(createProbe({}), () => dead).diagnose();
      assert.equal(result.ok, false);
      assert.match(result.message, /did not start/);
    });

    it('is skipped without a helper', async () => {
      const result = await new OptionalSessionChannelsCheck(createProbe({}), () => null).diagnose();
      assert.deepEqual([result.ok, result.message], [true, 'Skipped: there is no native helper to ask']);
    });
  });

  describe('OptionalGnomeExtensionCheck', () => {
    const env = {XDG_CURRENT_DESKTOP: 'GNOME', XDG_DATA_HOME: '/data'};
    const installed = '/data/gnome-shell/extensions/windows@linux-driver.appium.io/extension.js';
    const bundled = '/bundle/extension.js';
    const installedMetadata = '/data/gnome-shell/extensions/windows@linux-driver.appium.io/metadata.json';
    const current = {
      [installed]: 'v2',
      [bundled]: 'v2',
      ...METADATA,
      [installedMetadata]: METADATA['/bundle/metadata.json'],
    };
    const enabled = {'gsettings get org.gnome.shell enabled-extensions': "['windows@linux-driver.appium.io']"};
    const runCheck = (host: Host) => new OptionalGnomeExtensionCheck(createProbe(host), '/bundle').diagnose();

    it('passes when it is installed, current and enabled', async () => {
      const result = await runCheck({env, files: current, commands: enabled});
      assert.match(result.message, /installed and enabled/);
      assert.equal(result.ok, true);
    });

    it('finds a system-wide installation', async () => {
      const system = '/usr/share/gnome-shell/extensions/windows@linux-driver.appium.io/extension.js';
      const files = {
        ...METADATA,
        [bundled]: 'v2',
        [system]: 'v2',
        [system.replace('extension.js', 'metadata.json')]: METADATA['/bundle/metadata.json'],
      };
      const result = await runCheck({env, files, commands: enabled});
      assert.equal(result.ok, true);
    });

    it('fails when it is not installed', async () => {
      assert.match((await runCheck({env, files: METADATA})).message, /not installed/);
    });

    it('fails when the installed one differs from the bundled one', async () => {
      const result = await runCheck({env, files: {...current, [installed]: 'v1'}, commands: enabled});
      assert.equal(result.ok, false);
      assert.match(result.message, /differs from the one of the driver/);
    });

    it('fails when the installed metadata is older than the bundled one', async () => {
      const files = {...current, '/bundle/metadata.json': '{"shell-version":["50","51"]}'};
      const result = await runCheck({env, files, commands: enabled});
      assert.equal(result.ok, false);
      assert.match(result.message, /differs from the one of the driver/);
    });

    it('fails when the user turned it off', async () => {
      const key = 'gsettings get org.gnome.shell disabled-extensions';
      const commands = {...enabled, [key]: "['windows@linux-driver.appium.io']"};
      assert.match((await runCheck({env, files: current, commands})).message, /turned off/);
    });

    it('fails when the shell is a version that the extension does not list', async () => {
      const result = await runCheck({
        env,
        files: current,
        commands: {...enabled, 'gnome-shell --version': 'GNOME Shell 49.1'},
      });
      assert.equal(result.ok, false);
      assert.match(result.message, /GNOME Shell 49 does not load the extension/);
    });

    it('fails when it is not enabled or user extensions are off', async () => {
      const off = await runCheck({
        env,
        files: current,
        commands: {'gsettings get org.gnome.shell enabled-extensions': '@as []'},
      });
      assert.match(off.message, /not enabled/);
      const disabled = await runCheck({
        env,
        files: current,
        commands: {...enabled, 'gsettings get org.gnome.shell disable-user-extensions': 'true'},
      });
      assert.match(disabled.message, /user extensions disabled/);
    });

    it('is skipped outside GNOME', async () => {
      assert.match((await runCheck({env: {XDG_CURRENT_DESKTOP: 'KDE'}})).message, /Skipped/);
    });

    it('takes a session without a desktop name for GNOME when GNOME Shell runs', async () => {
      const bare = {XDG_DATA_HOME: '/data'};
      assert.match((await runCheck({env: bare, files: METADATA})).message, /Skipped/);
      const result = await runCheck({env: bare, files: METADATA, commands: {'pgrep -u 1000 -x gnome-shell': ''}});
      assert.match(result.message, /not installed/);
    });
  });

  describe('OptionalGnomeSessionCheck', () => {
    const corners = 'gsettings get org.gnome.desktop.interface enable-hot-corners';
    const animations = 'gsettings get org.gnome.desktop.interface enable-animations';
    const runCheck = (commands: Record<string, string>) =>
      new OptionalGnomeSessionCheck(createProbe({env: {XDG_CURRENT_DESKTOP: 'GNOME'}, commands})).diagnose();

    it('reports the settings and tells how to switch them off', async () => {
      const result = await runCheck({[corners]: 'true', [animations]: 'false'});
      assert.equal(result.ok, true);
      assert.match(result.message, /Hot corners: on; animations: off.*configure-gnome-session/);
    });

    it('has nothing to add when both are off', async () => {
      const result = await runCheck({[corners]: 'false', [animations]: 'false'});
      assert.equal(result.message, 'Hot corners: off; animations: off');
    });
  });
  describe('desktop files', () => {
    it('reads the keys of the entry group and the program of Exec', () => {
      const entry = parseDesktopEntry('[Other]\nExec=no\n[Desktop Entry]\n# Exec=comment\nExec=/a b/c\nName = N\n');
      assert.deepEqual(entry, {Exec: '/a b/c', Name: 'N'});
      assert.deepEqual(parseDesktopEntry(null), {});
      assert.equal(parseExecProgram('/usr/bin/x --flag'), '/usr/bin/x');
      assert.equal(parseExecProgram('"/my dir/x" --flag'), '/my dir/x');
      // The file holds two backslashes for one, and KWin splits at whitespace and double quotes only
      assert.equal(parseDesktopEntry('[Desktop Entry]\nExec="/a b\\\\c%d"\n').Exec, '"/a b\\c%d"');
      assert.equal(parseExecProgram('"/a b\\c%d" --flag'), '/a b\\c%d');
      assert.equal(parseExecProgram(undefined), null);
    });
  });

  describe('OptionalKdeAuthorizationCheck', () => {
    const HELPER = '/opt/appium-linux-helper';
    const USER_DIR = '/home/tester/.local/share/applications';
    const FILE = `${USER_DIR}/appium-linux-helper.desktop`;
    const GRANTS = [
      'X-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2',
      'X-KDE-Wayland-Interfaces=org_kde_kwin_fake_input',
    ];
    const entry = (...lines: string[]) => `[Desktop Entry]\nType=Application\n${lines.join('\n')}\n`;
    const good = entry(`Exec=${HELPER}`, ...GRANTS);
    const runCheck = (host: Host, helper: string | null = HELPER) =>
      new OptionalKdeAuthorizationCheck(
        createProbe({
          ...host,
          env: {XDG_CURRENT_DESKTOP: 'KDE', HOME: '/home/tester', ...host.env},
          commands: {'kwin_wayland --version': 'kwin 6.6.6', ...host.commands},
          files: {[HELPER]: '', ...host.files},
        }),
        () => helper,
      ).diagnose();

    it('skips a session that is not KDE, and finds a headless KWin by its process', async () => {
      assert.match((await runCheck({env: {XDG_CURRENT_DESKTOP: 'GNOME'}})).message, /not KDE/);
      const headless = await runCheck({
        env: {XDG_CURRENT_DESKTOP: ''},
        commands: {'pgrep -u 1000 -x kwin_wayland': '4242'},
      });
      assert.match(headless.message, /no desktop file/);
    });

    it('takes the variables of a test session as what the shell holds, and wants both', async () => {
      const both = {KWIN_WAYLAND_NO_PERMISSION_CHECKS: '1', KWIN_SCREENSHOT_NO_PERMISSION_CHECKS: '1'};
      const result = await runCheck({env: both});
      assert.equal(result.ok, true);
      assert.match(result.message, /are set here; a KWin that was started with them too/);
      assert.equal((await runCheck({env: {KWIN_WAYLAND_NO_PERMISSION_CHECKS: '1'}})).ok, false);
    });

    it('needs nothing from KWin 6.7.90 on, and is skipped when the version is not known', async () => {
      const at = async (version: string) => await runCheck({commands: {'kwin_wayland --version': version}});
      assert.equal((await at('kwin 6.7.89')).ok, false);
      for (const version of ['kwin 6.7.90', 'kwin 6.8.0']) {
        const result = await at(version);
        assert.equal(result.ok, true, version);
        assert.match(result.message, /need no desktop file/);
      }
      for (const version of ['', 'nonsense']) {
        const result = await at(version);
        assert.equal(result.ok, true);
        assert.match(result.message, /version of KWin is not known/);
      }
    });

    it('is skipped without a helper', async () => {
      const result = await runCheck({}, null);
      assert.equal(result.ok, true);
      assert.match(result.message, /no native helper/);
    });

    it('fails when no desktop file runs the helper, and the fix names the driver script', async () => {
      const result = await runCheck({});
      assert.equal(result.ok, false);
      assert.match(result.message, /no desktop file in the applications directories runs the helper at '\/opt/);
      const check = new OptionalKdeAuthorizationCheck(createProbe({}));
      assert.equal(check.hasAutofix(), false);
      assert.match(await check.fix(), /appium driver run linux configure-kde-session/);
    });

    it('fails when the file runs another program, or lacks a grant', async () => {
      const other = await runCheck({files: {[FILE]: entry('Exec=/usr/bin/other', ...GRANTS)}});
      assert.equal(other.ok, false);
      assert.match(other.message, /no desktop file/);
      const lacking = await runCheck({files: {[FILE]: entry(`Exec=${HELPER}`, GRANTS[0])}});
      assert.equal(lacking.ok, false);
      assert.match(lacking.message, /does not list org_kde_kwin_fake_input in X-KDE-Wayland-Interfaces/);
      assert.doesNotMatch(lacking.message, /ScreenShot2/);
    });

    it('passes for the file that the script writes, with or without quotes around the path', async () => {
      for (const exec of [`Exec=${HELPER}`, `Exec="${HELPER}"`, `Exec=${HELPER} --flag`]) {
        const result = await runCheck({files: {[FILE]: entry(exec, ...GRANTS)}});
        assert.equal(result.ok, true, `${exec}: ${result.message}`);
      }
    });

    it('reads back a path with a backslash and whitespace the way the script writes it', async () => {
      const odd = '/opt/a\\b c/appium-linux-helper';
      const result = await runCheck(
        {files: {[odd]: '', [FILE]: entry(`Exec="/opt/a\\\\b c/appium-linux-helper"`, ...GRANTS)}},
        odd,
      );
      assert.equal(result.ok, true, result.message);
    });

    it('splits a list of grants at commas, as KWin does, and not at semicolons', async () => {
      const grants = (sep: string) => [
        'X-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2',
        `X-KDE-Wayland-Interfaces=other${sep}org_kde_kwin_fake_input`,
      ];
      assert.equal((await runCheck({files: {[FILE]: entry(`Exec=${HELPER}`, ...grants(','))}})).ok, true);
      assert.equal((await runCheck({files: {[FILE]: entry(`Exec=${HELPER}`, ...grants(';'))}})).ok, false);
    });

    it('matches the program by its real path, whichever of the two is a link', async () => {
      const link = '/usr/local/bin/helper-link';
      const links = {[link]: HELPER};
      assert.equal((await runCheck({links, files: {[FILE]: entry(`Exec=${link}`, ...GRANTS)}})).ok, true);
      assert.equal((await runCheck({links, files: {[FILE]: good}}, link)).ok, true);
      const elsewhere = {'/opt/copy': '', [FILE]: entry('Exec=/opt/copy', ...GRANTS)};
      assert.equal((await runCheck({files: elsewhere})).ok, false);
    });

    it('does not take a relative program, since KWin would match it against its own directory', async () => {
      const result = await runCheck({
        files: {[FILE]: entry('Exec=appium-linux-helper', ...GRANTS), 'appium-linux-helper': ''},
      });
      assert.equal(result.ok, false);
    });

    it('looks in the data directories too, and in the home of the user when HOME is not set', async () => {
      const system = '/usr/local/share/applications/appium-linux-helper.desktop';
      assert.equal((await runCheck({files: {[system]: good}})).ok, true);
      const custom = await runCheck({
        env: {XDG_DATA_DIRS: '/srv/share'},
        files: {'/srv/share/applications/h.desktop': good},
      });
      assert.equal(custom.ok, true);
      const home = path.join(os.homedir(), '.local', 'share', 'applications', 'h.desktop');
      assert.equal((await runCheck({env: {HOME: ''}, files: {[home]: good}})).ok, true);
    });

    it('ignores a relative XDG_DATA_HOME and a relative XDG_DATA_DIRS entry', async () => {
      const files = {'rel/applications/h.desktop': good, 'share/applications/h.desktop': good};
      assert.equal((await runCheck({env: {XDG_DATA_HOME: 'rel', XDG_DATA_DIRS: 'share'}, files})).ok, false);
      const data = await runCheck({env: {XDG_DATA_HOME: '/data'}, files: {'/data/applications/h.desktop': good}});
      assert.equal(data.ok, true);
    });

    it('fails when another desktop file for the helper lacks the grants, which KWin may take instead', async () => {
      const other = '/usr/share/applications/other.desktop';
      const result = await runCheck({files: {[FILE]: good, [other]: entry(`Exec=${HELPER}`)}});
      assert.equal(result.ok, false);
      assert.match(result.message, new RegExp(`'${other}' does not list org.kde.KWin.ScreenShot2`));
    });

    it('leaves out the entries that KDE does not list', async () => {
      const bare = entry(`Exec=${HELPER}`);
      const skipped = {
        '/usr/share/applications/a.desktop': `${bare}NotShowIn=KDE;\n`,
        '/usr/share/applications/b.desktop': `${bare}OnlyShowIn=GNOME;\n`,
        '/usr/share/applications/c.desktop': `${bare}Hidden=true\n`,
        '/usr/share/applications/d.desktop': `${bare}TryExec=/opt/missing\n`,
        '/usr/share/applications/e.desktop': `[Desktop Entry]\nType=Link\nExec=${HELPER}\n`,
      };
      assert.equal((await runCheck({files: {[FILE]: good, ...skipped}})).ok, true);
      const listed = {'/usr/share/applications/f.desktop': `${bare}OnlyShowIn=KDE;\nTryExec=${HELPER}\n`};
      assert.equal((await runCheck({files: {[FILE]: good, ...listed}})).ok, false);
    });
  });
});
