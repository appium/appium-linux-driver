import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {OptionalAtspiPackageCheck} from '../../lib/doctor/atspi-checks.js';
import {createProbe} from '../helpers/doctor-probe.js';

const SERVICE = '/usr/share/dbus-1/services/org.a11y.Bus.service';
const LAUNCHER = '/usr/libexec/at-spi-bus-launcher';

describe('OptionalAtspiPackageCheck', () => {
  const service = (exec: string) => `[D-BUS Service]\nName=org.a11y.Bus\nExec=${exec} --launch-immediately\n`;

  it('passes when the programs of the service are there', async () => {
    const probe = createProbe({
      files: {[SERVICE]: service(LAUNCHER), [LAUNCHER]: '', '/usr/libexec/at-spi2-registryd': ''},
    });
    const result = await new OptionalAtspiPackageCheck(probe).diagnose();
    assert.equal(result.ok, true);
    assert.match(result.message, /at-spi-bus-launcher/);
  });

  it('finds the service in the data directories of the session', async () => {
    const exec = '/opt/atspi/at-spi-bus-launcher';
    const probe = createProbe({
      env: {XDG_DATA_DIRS: '/opt/share::/var/share'},
      files: {
        '/var/share/dbus-1/services/org.a11y.Bus.service': service(exec),
        [exec]: '',
        '/opt/atspi/at-spi2-registryd': '',
      },
    });
    assert.equal((await new OptionalAtspiPackageCheck(probe).diagnose()).ok, true);
  });

  it('uses the default data directories when XDG_DATA_DIRS is set but empty', async () => {
    const probe = createProbe({
      env: {XDG_DATA_DIRS: ''},
      files: {[SERVICE]: service(LAUNCHER), [LAUNCHER]: '', '/usr/libexec/at-spi2-registryd': ''},
    });
    assert.equal((await new OptionalAtspiPackageCheck(probe).diagnose()).ok, true);
  });

  it('ignores a relative data directory and finds the service in the data directory of the user', async () => {
    const exec = '/home/u/atspi/at-spi-bus-launcher';
    const probe = createProbe({
      env: {XDG_DATA_HOME: '/home/u/share', XDG_DATA_DIRS: 'share:/nowhere'},
      files: {
        '/home/u/share/dbus-1/services/org.a11y.Bus.service': service(exec),
        [exec]: '',
        '/home/u/atspi/at-spi2-registryd': '',
        'share/dbus-1/services/org.a11y.Bus.service': service('/relative/launcher'),
      },
    });
    const result = await new OptionalAtspiPackageCheck(probe).diagnose();
    assert.equal(result.ok, true);
    assert.match(result.message, /\/home\/u\/atspi/);
  });

  it('fails when there is no service file', async () => {
    const result = await new OptionalAtspiPackageCheck(createProbe({})).diagnose();
    assert.equal(result.ok, false);
    assert.match(result.message, /at-spi2-core is not installed/);
  });

  it('names the program that the service starts but that is gone', async () => {
    const probe = createProbe({files: {[SERVICE]: service(LAUNCHER), [LAUNCHER]: ''}});
    const result = await new OptionalAtspiPackageCheck(probe).diagnose();
    assert.equal(result.ok, false);
    assert.match(result.message, /incomplete: \/usr\/libexec\/at-spi2-registryd not found/);
  });

  it('says what to install', async () => {
    assert.match(await new OptionalAtspiPackageCheck(createProbe({})).fix(), /at-spi2-core/);
  });
});
