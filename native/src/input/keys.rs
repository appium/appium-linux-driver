//! Maps characters to Linux evdev key codes of the US layout, which the compositors' virtual keyboards use.

/// evdev code of the left Shift key
pub const KEY_LEFTSHIFT: u32 = 42;
const KEY_ENTER: u32 = 28;
const KEY_TAB: u32 = 15;

const DIGITS: [u32; 10] = [11, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const LETTERS: [u32; 26] = [
    30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50, 49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45,
    21, 44,
];
const SHIFTED_DIGITS: &str = ")!@#$%^&*(";

/// Returns the key and whether Shift must be held for the character, or None if the layout has no such key
pub fn key_for_char(c: char) -> Option<(u32, bool)> {
    let plain = |code| Some((code, false));
    let shifted = |code| Some((code, true));
    match c {
        'a'..='z' => plain(LETTERS[c as usize - 'a' as usize]),
        'A'..='Z' => shifted(LETTERS[c as usize - 'A' as usize]),
        '0'..='9' => plain(DIGITS[c as usize - '0' as usize]),
        '\n' => plain(KEY_ENTER),
        '\t' => plain(KEY_TAB),
        ' ' => plain(57),
        '-' => plain(12),
        '=' => plain(13),
        '[' => plain(26),
        ']' => plain(27),
        ';' => plain(39),
        '\'' => plain(40),
        '`' => plain(41),
        '\\' => plain(43),
        ',' => plain(51),
        '.' => plain(52),
        '/' => plain(53),
        '_' => shifted(12),
        '+' => shifted(13),
        '{' => shifted(26),
        '}' => shifted(27),
        ':' => shifted(39),
        '"' => shifted(40),
        '~' => shifted(41),
        '|' => shifted(43),
        '<' => shifted(51),
        '>' => shifted(52),
        '?' => shifted(53),
        _ => SHIFTED_DIGITS
            .find(c)
            .and_then(|i| DIGITS.get(i))
            .map(|&code| (code, true)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_letters_and_digits() {
        assert_eq!(key_for_char('a'), Some((30, false)));
        assert_eq!(key_for_char('A'), Some((30, true)));
        assert_eq!(key_for_char('q'), Some((16, false)));
        assert_eq!(key_for_char('m'), Some((50, false)));
        assert_eq!(key_for_char('1'), Some((2, false)));
        assert_eq!(key_for_char('0'), Some((11, false)));
    }

    #[test]
    fn maps_shifted_symbols() {
        assert_eq!(key_for_char('!'), Some((2, true)));
        assert_eq!(key_for_char(')'), Some((11, true)));
        assert_eq!(key_for_char('?'), Some((53, true)));
        assert_eq!(key_for_char('_'), Some((12, true)));
    }

    #[test]
    fn maps_whitespace() {
        assert_eq!(key_for_char(' '), Some((57, false)));
        assert_eq!(key_for_char('\n'), Some((28, false)));
        assert_eq!(key_for_char('\t'), Some((15, false)));
    }

    #[test]
    fn rejects_characters_outside_the_layout() {
        assert_eq!(key_for_char('ü'), None);
        assert_eq!(key_for_char('€'), None);
    }
}
