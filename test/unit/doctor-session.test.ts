import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {OptionalEnvironmentCheck} from '../../lib/doctor/session-checks.js';
import {createProbe} from '../helpers/doctor-probe.js';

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
