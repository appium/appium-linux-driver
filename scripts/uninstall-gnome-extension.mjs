// Driver script: removes the GNOME Shell extension of the driver and takes it out of the enabled extensions.
//   appium driver run linux uninstall-gnome-extension [-- --files-only] [--dir <extensions directory>]
import {run} from './lib/gnome-extension.mjs';

run('uninstall', process.argv.slice(2));
