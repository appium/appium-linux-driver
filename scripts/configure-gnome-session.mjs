// Driver script: sets up a GNOME session for automation by switching off what gets in the way of input.
//   appium driver run linux configure-gnome-session [-- --restore]
// A pointer that passes the top-left corner opens the overview through the hot corner, which swallows the click that
// follows, and a window that is still animating is hit at the wrong place. `--restore` gives the settings back
// their defaults. The settings are those of the user, so run it in the session that is meant for automation.
import {spawnSync} from 'node:child_process';
import {parseArgs} from 'node:util';

const SCHEMA = 'org.gnome.desktop.interface';
const SETTINGS = {'enable-hot-corners': 'false', 'enable-animations': 'false'};

function fail(message) {
  process.stderr.write(`configure-gnome-session: ${message}\n`);
  process.exit(1);
}

function gsettings(...args) {
  const result = spawnSync('gsettings', args, {encoding: 'utf8'});
  if (result.error) {
    fail(`gsettings is not available: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`gsettings ${args.join(' ')} failed: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function main() {
  let restore;
  try {
    ({restore} = parseArgs({options: {restore: {type: 'boolean'}}, allowPositionals: false}).values);
  } catch (e) {
    fail(e.message);
  }
  for (const [key, value] of Object.entries(SETTINGS)) {
    if (restore) {
      gsettings('reset', SCHEMA, key);
      process.stdout.write(`Reset ${SCHEMA} ${key} to its default (${gsettings('get', SCHEMA, key)})\n`);
    } else {
      const before = gsettings('get', SCHEMA, key);
      gsettings('set', SCHEMA, key, value);
      process.stdout.write(`Set ${SCHEMA} ${key} to ${value} (was ${before})\n`);
    }
  }
}

main();
