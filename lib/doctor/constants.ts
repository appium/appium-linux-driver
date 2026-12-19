import path from 'node:path';

import {getModuleRoot} from '../utils/index.js';

/** The directory name and the id of the extension of the driver in GNOME Shell */
export const EXTENSION_UUID = 'windows@linux-driver.appium.io';
export const BUNDLED_EXTENSION = path.join(getModuleRoot(), 'native', 'shell-extension');
export const CONFIGURE_GNOME = 'appium driver run linux configure-gnome-session';
export const CONFIGURE_KDE = 'appium driver run linux configure-kde-session';
