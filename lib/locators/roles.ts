/**
 * Toolkits disagree on the strings they send (Qt/ATK: `push button`), so the legacy ATK spellings are accepted
 * wherever users type a role name.
 */
const LEGACY_ROLE_NAMES: Readonly<Record<string, string>> = {
  'push button': 'button',
  push_button: 'button',
};

/** @returns The role name that the user's spelling stands for */
export const resolveRoleName = (selector: string): string => LEGACY_ROLE_NAMES[selector] ?? selector;

/** XML tag for an AT-SPI role name. `push button` becomes `push_button`, as in KDE's selenium-webdriver-at-spi */
export function getRoleTag(role: string): string {
  return role.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^([^A-Za-z_])/, '_$1');
}

/** @returns Whether the role name is the one the user typed: spelled as a role name, a legacy name or an XML tag */
export const matchesRoleName = (roleName: string, selector: string): boolean =>
  roleName === resolveRoleName(selector) || getRoleTag(roleName) === getRoleTag(resolveRoleName(selector));
