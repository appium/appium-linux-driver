// The doctor checks of the driver, as one module for the `doctor` block of package.json. Appium runs them in the order
// of the export names, which `export *` leaves sorted: the required checks come first, the GNOME checks, the helper and
// the KDE checks follow the general ones, and `optionalSessionChannelsCheck` is last, since it shows the result of the rest.
export * from './atspi-checks.js';
export * from './channel-checks.js';
export * from './compositor-checks.js';
export * from './gnome-checks.js';
export * from './helper-checks.js';
export * from './stream-checks.js';
export * from './kde-checks.js';
export * from './platform-checks.js';
export * from './session-checks.js';
