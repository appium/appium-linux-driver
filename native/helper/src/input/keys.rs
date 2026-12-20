//! Maps characters to Linux evdev key codes of the US layout. The compositor interprets the codes through its
//! current keymap, so `input.type` is only right when that keymap is the US one, see `layout_of_keymap`.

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

/// Reads the primary layout from the text of an XKB keymap, e.g. `us` from `xkb_symbols "pc_us_inet(evdev)"`
/// (compositors write `pc+us+inet(evdev)` or the same with underscores).
/// The helper types only with the US layout, so a different one must be known before typing.
pub fn layout_of_keymap(keymap: &str) -> Option<String> {
    let rest = keymap.split_once("xkb_symbols \"")?.1;
    let symbols = rest.split_once('"')?.0;
    symbol_parts(symbols).into_iter().find_map(|part| {
        let name = part.split(['(', ':']).next().unwrap_or_default();
        if name.is_empty() || matches!(name, "pc" | "inet" | "evdev" | "group" | "level5") {
            return None;
        }
        // A variant such as `us(dvorak)` is another layout; `basic` is the plain one
        match part.split_once('(').and_then(|(_, v)| v.split_once(')')) {
            Some((variant, _)) if variant != "basic" => Some(format!("{name}({variant})")),
            _ => Some(name.to_owned()),
        }
    })
}

/// Splits at `+` and `_`, but not inside parentheses, where a variant name may contain an underscore
fn symbol_parts(symbols: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let (mut depth, mut start) = (0usize, 0);
    for (i, c) in symbols.char_indices() {
        match c {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            '+' | '_' if depth == 0 => {
                parts.push(&symbols[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    parts.push(&symbols[start..]);
    parts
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

    #[test]
    fn reads_the_primary_layout_of_a_keymap() {
        let keymap =
            |symbols: &str| format!("xkb_keymap {{\n xkb_symbols \"{symbols}\" {{ }};\n}};");
        assert_eq!(
            layout_of_keymap(&keymap("pc+us+inet(evdev)")).as_deref(),
            Some("us")
        );
        assert_eq!(
            layout_of_keymap(&keymap("pc+de+us:2+inet(evdev)")).as_deref(),
            Some("de")
        );
        assert_eq!(
            layout_of_keymap(&keymap("pc+fr(azerty)+inet(evdev)")).as_deref(),
            Some("fr(azerty)")
        );
        assert_eq!(
            layout_of_keymap(&keymap("pc+us(dvorak)+inet(evdev)")).as_deref(),
            Some("us(dvorak)")
        );
        assert_eq!(
            layout_of_keymap(&keymap("pc+us(basic)+inet(evdev)")).as_deref(),
            Some("us")
        );
        assert_eq!(
            layout_of_keymap(&keymap("pc_us_inet(evdev)")).as_deref(),
            Some("us")
        );
        assert_eq!(
            layout_of_keymap(&keymap("pc_de_us:2_inet(evdev)")).as_deref(),
            Some("de")
        );
        assert_eq!(
            layout_of_keymap(&keymap("pc_us(dvorak)_inet(evdev)")).as_deref(),
            Some("us(dvorak)")
        );
        assert_eq!(
            layout_of_keymap(&keymap("pc_cz(qwerty_bksl)_inet(evdev)")).as_deref(),
            Some("cz(qwerty_bksl)")
        );
        assert_eq!(layout_of_keymap(&keymap("pc+inet(evdev)")), None);
        assert_eq!(layout_of_keymap("not a keymap"), None);
    }
}
