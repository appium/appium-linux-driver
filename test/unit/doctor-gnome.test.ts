import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {OptionalGnomeExtensionCheck, OptionalGnomeSessionCheck} from '../../lib/doctor/gnome-checks.js';
import {createProbe} from '../helpers/doctor-probe.js';
import type {Host} from '../helpers/doctor-probe.js';

const METADATA = {'/bundle/metadata.json': JSON.stringify({'shell-version': ['50']})};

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
