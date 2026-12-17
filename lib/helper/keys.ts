import {errors} from 'appium/driver.js';

/** The W3C WebDriver "NULL" key: releases the modifiers that a key sequence holds */
export const NULL_KEY = '\uE000';

/** Linux evdev codes of the W3C special keys (private use code points \uE000 to \uE05x) */
const SPECIAL_KEYS: Record<string, number> = {
  '\uE002': 138, // Help
  '\uE003': 14, // Backspace
  '\uE004': 15, // Tab
  '\uE005': 355, // Clear
  '\uE006': 28, // Return
  '\uE007': 96, // Enter, which W3C defines as the numpad Enter
  '\uE008': 42, // Shift
  '\uE009': 29, // Control
  '\uE00A': 56, // Alt
  '\uE00B': 119, // Pause
  '\uE00C': 1, // Escape
  '\uE00D': 57, // Space
  '\uE00E': 104, // Page Up
  '\uE00F': 109, // Page Down
  '\uE010': 107, // End
  '\uE011': 102, // Home
  '\uE012': 105, // Left
  '\uE013': 103, // Up
  '\uE014': 106, // Right
  '\uE015': 108, // Down
  '\uE016': 110, // Insert
  '\uE017': 111, // Delete
  '\uE018': 39, // Semicolon
  '\uE019': 13, // Equals
  '\uE01A': 82, // Numpad 0
  '\uE01B': 79,
  '\uE01C': 80,
  '\uE01D': 81,
  '\uE01E': 75,
  '\uE01F': 76,
  '\uE020': 77,
  '\uE021': 71,
  '\uE022': 72,
  '\uE023': 73, // Numpad 9
  '\uE024': 55, // Multiply
  '\uE025': 78, // Add
  '\uE026': 121, // Separator (numpad comma)
  '\uE027': 74, // Subtract
  '\uE028': 83, // Decimal
  '\uE029': 98, // Divide
  '\uE031': 59, // F1 to F10
  '\uE032': 60,
  '\uE033': 61,
  '\uE034': 62,
  '\uE035': 63,
  '\uE036': 64,
  '\uE037': 65,
  '\uE038': 66,
  '\uE039': 67,
  '\uE03A': 68,
  '\uE03B': 87, // F11
  '\uE03C': 88, // F12
  '\uE03D': 125, // Meta
  '\uE050': 54, // Right Shift
  '\uE051': 97, // Right Control
  '\uE052': 100, // Right Alt
  '\uE053': 126, // Right Meta
  // The numpad navigation keys act as the navigation keys, as they do with Num Lock off
  '\uE054': 104,
  '\uE055': 109,
  '\uE056': 107,
  '\uE057': 102,
  '\uE058': 105,
  '\uE059': 103,
  '\uE05A': 106,
  '\uE05B': 108,
  '\uE05C': 110,
  '\uE05D': 111,
};

/** The modifiers among the special keys: a sequence holds them until it releases them */
const MODIFIER_CODES = new Set([42, 29, 56, 125, 54, 97, 100, 126]);

/**
 * @param key - A single W3C key value
 * @returns The evdev code if it is a special key with one, else undefined
 */
export function getSpecialKeyCode(key: string): number | undefined {
  return SPECIAL_KEYS[key];
}

/** @returns Whether the evdev code is a modifier key */
export function isModifierCode(code: number): boolean {
  return MODIFIER_CODES.has(code);
}

/** @returns Whether the value is in the private use range that W3C reserves for special keys */
export function isSpecialKeyRange(key: string): boolean {
  return key >= '\uE000' && key <= '\uE05F';
}

/**
 * @param key - A single W3C key value
 * @throws {errors.InvalidArgumentError} If it is a special key that has no Linux key
 */
export function ensureKnownKey(key: string): void {
  if (key !== NULL_KEY && isSpecialKeyRange(key) && getSpecialKeyCode(key) === undefined) {
    throw new errors.InvalidArgumentError(
      `The special key U+${key.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')} is not supported`,
    );
  }
}

/** @returns Whether the text holds a W3C special key, which has to be pressed and cannot be set as text */
export function containsSpecialKeys(text: string): boolean {
  return Array.from(text).some(isSpecialKeyRange);
}
