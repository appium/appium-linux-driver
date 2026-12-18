// Driver script: sets up a GNOME session for the driver: installs and enables the GNOME Shell extension that serves
// windows, screenshots and the clipboard (any program on the session bus can then use them), and switches off what
// gets in the way of input.
//   appium driver run linux configure-gnome-session [-- --restore] [--keep-settings] [--keep-extension] [--files-only]
//     [--dir <extensions directory>]
// GNOME Shell loads extensions when it starts, so log out and in again after the first run. A pointer that passes the
// top-left corner opens the overview through the hot corner, which swallows the click that follows, and a window that
// is still animating is hit at the wrong place. `--restore` removes the extension and gives the settings their
// defaults back. `--keep-settings` leaves hot corners and animations alone, for a desktop that is also used by hand;
// `--keep-extension` leaves the extension alone, to change only those settings (or to give them back without removing
// the extension); `--files-only` copies or removes only the files of the extension and leaves every setting alone.
// The two parts do not depend on each other: when one fails, the other still runs. The settings are those of the
// user, so run it in the session that is meant for automation.
import {parseArgs} from 'node:util';

import {install, uninstall} from './lib/gnome-extension.mjs';
import {GsettingsMissingError, gsettings} from './lib/gsettings.mjs';

const SCHEMA = 'org.gnome.desktop.interface';
const SETTINGS = {'enable-hot-corners': 'false', 'enable-animations': 'false'};

/** @returns The messages of the parts that failed */
async function main() {
  const {values} = parseArgs({
    options: {
      restore: {type: 'boolean'},
      'keep-settings': {type: 'boolean'},
      'keep-extension': {type: 'boolean'},
      'files-only': {type: 'boolean'},
      dir: {type: 'string'},
    },
    allowPositionals: false,
  });
  const failures = [];
  const attempt = async (step) => {
    try {
      await step();
    } catch (e) {
      failures.push(e.message);
    }
  };
  // The extension goes last, since its notice to log in again is the one to read
  if (!values['files-only'] && !values['keep-settings']) {
    await attempt(async () => await configureSettings(values.restore));
  }
  if (!values['keep-extension']) {
    await attempt(async () => await (values.restore ? uninstall(values) : install(values)));
  }
  return failures;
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
    process.stderr.write('gsettings is not available, so hot corners and animations are left as they are.\n');
  }
}

try {
  for (const failure of await main()) {
    process.stderr.write(`configure-gnome-session: ${failure}\n`);
    process.exitCode = 1;
  }
} catch (e) {
  process.stderr.write(`configure-gnome-session: ${e.message}\n`);
  process.exitCode = 1;
}
