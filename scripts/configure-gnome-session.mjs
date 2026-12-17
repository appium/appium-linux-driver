// Driver script: sets up a GNOME session for automation by switching off what gets in the way of input.
//   appium driver run linux configure-gnome-session [-- --restore]
// A pointer that passes the top-left corner opens the overview through the hot corner, which swallows the click that
// follows, and a window that is still animating is hit at the wrong place. `--restore` gives the settings back
// their defaults. The settings are those of the user, so run it in the session that is meant for automation.
import {execFile} from 'node:child_process';
import {parseArgs, promisify} from 'node:util';

const exec = promisify(execFile);
const SCHEMA = 'org.gnome.desktop.interface';
const SETTINGS = {'enable-hot-corners': 'false', 'enable-animations': 'false'};

async function gsettings(...args) {
  try {
    return (await exec('gsettings', args)).stdout.trim();
  } catch (e) {
    const reason =
      e.code === 'ENOENT'
        ? `gsettings is not available: ${e.message}`
        : `gsettings ${args.join(' ')} failed: ${e.stderr?.trim()}`;
    throw new Error(reason, {cause: e});
  }
}

async function main() {
  const {restore} = parseArgs({options: {restore: {type: 'boolean'}}, allowPositionals: false}).values;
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
}

try {
  await main();
} catch (e) {
  process.stderr.write(`configure-gnome-session: ${e.message}\n`);
  process.exitCode = 1;
}
