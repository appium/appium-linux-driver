// Driver script: installs the GNOME Shell extension that lets the driver read and move windows under GNOME (Mutter).
//   appium driver run linux install-gnome-extension [-- --files-only] [--dir <extensions directory>]
import {run} from './gnome-extension.mjs';

run('install', process.argv.slice(2));
