/** The W3C WebDriver "NULL" key: releases the modifiers that a key sequence holds */
export const NULL_KEY = '';

/** Linux evdev codes of the W3C special keys (private use code points  to \uE05x) */
const SPECIAL_KEYS: Record<string, number> = {
  '': 14, // Backspace
  '': 15, // Tab
  '': 28, // Return
  '': 28, // Enter
  '': 42, // Shift
  '': 29, // Control
  '': 56, // Alt
  '': 1, // Escape
  '': 57, // Space
  '': 104, // Page Up
  '': 109, // Page Down
  '': 107, // End
  '': 102, // Home
  '': 105, // Left
  '': 103, // Up
  '': 106, // Right
  '': 108, // Down
  '': 110, // Insert
  '': 111, // Delete
  '': 82, // Numpad 0
  '': 79,
  '': 80,
  '': 81,
  '': 75,
  '': 76,
  '': 77,
  '': 71,
  '': 72,
  '': 73, // Numpad 9
  '': 55, // Multiply
  '': 78, // Add
  '': 74, // Subtract
  '': 83, // Decimal
  '': 98, // Divide
  '': 59, // F1 to F10
  '': 60,
  '': 61,
  '': 62,
  '': 63,
  '': 64,
  '': 65,
  '': 66,
  '': 67,
  '': 68,
  '': 87, // F11
  '': 88, // F12
  '': 125, // Meta
  '': 54, // Right Shift
  '': 97, // Right Control
  '': 100, // Right Alt
  '': 126, // Right Meta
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
  return key >= '' && key <= '';
}
