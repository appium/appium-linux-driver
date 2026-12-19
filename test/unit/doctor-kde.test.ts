import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {parseDesktopEntry, parseExecProgram} from '../../lib/doctor/desktop-file.js';
import {OptionalKdeAuthorizationCheck, OptionalKdeDecorationCheck} from '../../lib/doctor/kde-checks.js';
import {createProbe} from '../helpers/doctor-probe.js';
import type {Host} from '../helpers/doctor-probe.js';

const PLUGINS = '/usr/lib/qt6/plugins';
const KDE: Host = {env: {XDG_CURRENT_DESKTOP: 'KDE'}, commands: {'qtpaths6 --plugin-dir': PLUGINS}};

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

describe('OptionalKdeDecorationCheck', () => {
  const check = (host: Host) => new OptionalKdeDecorationCheck(createProbe(host)).diagnose();

  it('skips a session that is not KDE', async () => {
    const result = await check({env: {XDG_CURRENT_DESKTOP: 'GNOME'}});
    assert.equal(result.ok, true);
    assert.match(result.message, /not KDE/);
  });

  it('passes with a theme of KDecoration 3 and lists it', async () => {
    const result = await check({...KDE, files: {[`${PLUGINS}/org.kde.kdecoration3/org.kde.breeze.so`]: ''}});
    assert.equal(result.ok, true);
    assert.match(result.message, /org\.kde\.breeze/);
  });

  it('accepts a theme of KDecoration 2', async () => {
    assert.equal((await check({...KDE, files: {[`${PLUGINS}/org.kde.kdecoration2/org.kde.oxygen.so`]: ''}})).ok, true);
  });

  it('does not count the Aurorae loaders or the settings modules as themes', async () => {
    const result = await check({
      ...KDE,
      files: {
        [`${PLUGINS}/org.kde.kdecoration3/org.kde.kwin.aurorae.so`]: '',
        [`${PLUGINS}/org.kde.kdecoration3/org.kde.kwin.aurorae.v2.so`]: '',
        [`${PLUGINS}/org.kde.kdecoration3.kcm/kcm_breezedecoration.so`]: '',
      },
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /No decoration theme/);
  });

  it('asks qmake6 when qtpaths6 is not installed', async () => {
    const result = await check({
      env: KDE.env,
      commands: {'qmake6 -query QT_INSTALL_PLUGINS': PLUGINS},
      files: {[`${PLUGINS}/org.kde.kdecoration3/org.kde.breeze.so`]: ''},
    });
    assert.equal(result.ok, true);
  });

  it('scans the usual directories when neither Qt tool is installed', async () => {
    const result = await check({
      env: KDE.env,
      files: {'/usr/lib/x86_64-linux-gnu/qt6/plugins/org.kde.kdecoration3/org.kde.breeze.so': ''},
    });
    assert.equal(result.ok, true);
    assert.match(result.message, /org\.kde\.breeze/);
  });

  it('reports a missing theme in the usual directories as well', async () => {
    const result = await check({env: KDE.env, files: {'/usr/lib64/qt6/plugins/platforms/libqxcb.so': ''}});
    assert.equal(result.ok, false);
    assert.match(result.message, /'\/usr\/lib64\/qt6\/plugins'/);
  });

  it('looks in QT_PLUGIN_PATH too', async () => {
    const result = await check({
      env: {...KDE.env, QT_PLUGIN_PATH: '/opt/qt/plugins'},
      commands: KDE.commands,
      files: {[`${PLUGINS}/x`]: '', '/opt/qt/plugins/org.kde.kdecoration3/org.kde.breeze.so': ''},
    });
    assert.equal(result.ok, true);
  });

  it('skips when no plugin directory exists', async () => {
    const result = await check({env: KDE.env});
    assert.equal(result.ok, true);
    assert.match(result.message, /Skipped: no Qt 6 plugin directory was found/);
  });
});
