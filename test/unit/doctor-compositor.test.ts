import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {OptionalCompositorCheck} from '../../lib/doctor/compositor-checks.js';
import {createProbe} from '../helpers/doctor-probe.js';
import type {Host} from '../helpers/doctor-probe.js';

const METADATA = {'/bundle/metadata.json': JSON.stringify({'shell-version': ['50']})};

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
      (
        await runCheck({
          env: {XDG_CURRENT_DESKTOP: 'KDE'},
          commands: {'kwin_wayland --version': `kwin ${version}`},
        })
      ).message;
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
