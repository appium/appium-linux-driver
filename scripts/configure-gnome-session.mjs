// Driver script: sets up a GNOME session for the driver: installs the GNOME Shell extension that serves windows,
// screenshots and the clipboard, and switches off what gets in the way of input.
//   appium driver run linux configure-gnome-session [-- --restore] [--keep-settings] [--files-only] [--dir <extensions directory>]
// GNOME Shell loads extensions when it starts, so log out and in again after the first run. A pointer that passes the
// top-left corner opens the overview through the hot corner, which swallows the click that follows, and a window that
// is still animating is hit at the wrong place. `--restore` removes the extension and gives the settings their
// defaults back. `--keep-settings` leaves hot corners and animations alone, for a desktop that is also used by hand;
// `--files-only` copies or removes only the files of the extension and leaves every setting alone. The settings are
// those of the user, so run it in the session that is meant for automation.
import {parseArgs} from 'node:util';

import {install, uninstall} from './lib/gnome-extension.mjs';
import {GsettingsMissingError, gsettings} from './lib/gsettings.mjs';

const SCHEMA = 'org.gnome.desktop.interface';
const SETTINGS = {'enable-hot-corners': 'false', 'enable-animations': 'false'};

async function main() {
  const {values} = parseArgs({
    options: {
      restore: {type: 'boolean'},
      'keep-settings': {type: 'boolean'},
      'files-only': {type: 'boolean'},
      dir: {type: 'string'},
    },
    allowPositionals: false,
  });
  // The extension goes last, since its notice to log in again is the one to read
  if (!values['files-only'] && !values['keep-settings']) {
    await configureSettings(values.restore);
  }
  await (values.restore ? uninstall(values) : install(values));
}

async function configureSettings(restore) {
  try {
    for (const [key, value] of Object.entries(SETTINGS)) {
      if (restore) {
        await gsettings('reset', SCHEMA, key);
        process.stdout.write(`Reset ${SCHEMA} ${key} to its default (${await gsettings('get', SCHEMA, key)})\n`);
      } else {
        const before = await gsettings('get', SCHEMA, key);
        await gsettings('set', SCHEMA, key, value);
        process.stdout.write(`Set ${SCHEMA} ${key} to ${value} (was ${before})\n`);
      }
    }
  } catch (e) {
    if (!(e instanceof GsettingsMissingError)) {
      throw e;
    }
    process.stdout.write('gsettings is not available, so hot corners and animations are left as they are.\n');
  }
}

try {
  await main();
} catch (e) {
  process.stderr.write(`configure-gnome-session: ${e.message}\n`);
  process.exitCode = 1;
}
