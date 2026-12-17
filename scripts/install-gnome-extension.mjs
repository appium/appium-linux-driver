// Driver script: installs the GNOME Shell extension that lets the driver read and move windows under GNOME (Mutter).
//   appium driver run linux install-gnome-extension [-- --files-only] [--dir <extensions directory>]
import {run} from './lib/gnome-extension.mjs';

await run('install', process.argv.slice(2));
