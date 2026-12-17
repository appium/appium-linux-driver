//! Reads the XKB keymap text that Mutter hands out and adds scratch keys to it, so that a character that no layout
//! key has can be typed by its keysym. Plain string work: no XKB library is needed.

use std::collections::HashSet;

const UNICODE_KEYSYM: u32 = 0x0100_0000;
/// XKB key codes that Mutter accepts for a virtual key beyond the layout keys (evdev 352..=437 and 480..=542)
const SCRATCH_CODES: [std::ops::RangeInclusive<u32>; 2] = [360..=445, 488..=550];
/// The range of the free key codes that new scratch keys are declared in
const DECLARED_CODES: std::ops::RangeInclusive<u32> = 488..=550;
/// Appended to the name of the keycodes of a keymap with scratch keys, which marks them as ours
const SCRATCH_MARK: &str = "+appium-scratch";
/// How many scratch keys one keymap gets; Mutter has about 130 usable ones
const MAX_SCRATCH_KEYS: usize = 120;

/// The keysym that types `c` through a scratch key
pub fn scratch_keysym(c: char) -> u32 {
    UNICODE_KEYSYM | u32::from(c)
}

/// The keysym of a character as `xkb_utf32_to_keysym` gives it: the legacy keysym where one exists, else the Unicode
/// one. None for a character that has no keysym, e.g. a NUL.
pub fn keysym_of(c: char) -> Option<u32> {
    // Compositors have a Return key, not a Linefeed one
    if c == '\n' {
        return Some(0xff0d);
    }
    match xkeysym::Keysym::from_char(c).raw() {
        0 => None,
        // A control character without a key of its own has no keysym worth typing
        keysym if c.is_control() && keysym >= UNICODE_KEYSYM => None,
        keysym => Some(keysym),
    }
}

/// A parsed XKB keymap: the keysyms that its keys type and the keys that can take another one
pub struct Keymap {
    text: String,
    /// The keysyms of group 1 at levels 0 to 2, which Mutter's `NotifyKeyboardKeysym` can press
    reachable: HashSet<u32>,
    slots: Vec<Slot>,
    /// Whether the keymap has the mark of `with_scratch`, which a helper that was killed has left
    scratch: bool,
}

impl Keymap {
    /// Reads the keymap text; what it does not understand is left out, so that fewer keysyms are reachable
    pub fn parse(text: String) -> Self {
        let (symbols, keycodes) = (
            section(&text, "xkb_symbols"),
            section(&text, "xkb_keycodes"),
        );
        let codes = key_codes(keycodes);
        let maximum = codes.maximum;
        let mut reachable = HashSet::new();
        let mut slots = Vec::new();
        for (name, body) in keys(symbols) {
            let levels = first_levels(body);
            reachable.extend(levels.iter().take(3).copied());
            let code = codes.by_name.get(name).copied();
            if levels.len() == 1
                && code.is_some_and(|c| SCRATCH_CODES.iter().any(|r| r.contains(&c)))
            {
                slots.push(Slot::Repoint(name.to_owned()));
            }
        }
        let used: HashSet<u32> = codes.by_name.values().copied().collect();
        let declarable = text.contains("minimum = 8;") && symbols.contains("\tmodifier_map ");
        if declarable {
            // The highest key code is not usable: Mutter loops below it
            slots.extend(
                DECLARED_CODES
                    .rev()
                    .filter(|c| !used.contains(c) && *c < maximum)
                    .map(Slot::Declare),
            );
        }
        let scratch = keycodes_name(&text).is_some_and(|name| name.contains(SCRATCH_MARK));
        Self {
            text,
            reachable,
            slots,
            scratch,
        }
    }

    /// Whether a scratch key of an earlier `with_scratch` is still in the keymap
    pub fn has_scratch(&self) -> bool {
        self.scratch
    }

    /// Whether a layout key types the keysym
    pub fn has(&self, keysym: u32) -> bool {
        self.reachable.contains(&keysym)
    }

    /// How many characters one scratch keymap can add
    pub fn capacity(&self) -> usize {
        self.slots.len().min(MAX_SCRATCH_KEYS)
    }

    /// The keymap with a scratch key for each character, which `scratch_keysym` types; None if they do not all fit
    pub fn with_scratch(&self, chars: &[char]) -> Option<String> {
        if chars.len() > self.capacity() {
            return None;
        }
        let mut text = self.text.clone();
        let (mut declarations, mut definitions) = (String::new(), String::new());
        for (&c, slot) in chars.iter().zip(&self.slots) {
            let keysym = scratch_keysym(c);
            match slot {
                Slot::Repoint(name) => text = repoint(&text, name, keysym)?,
                Slot::Declare(code) => {
                    declarations.push_str(&format!("\t<UC{code}> = {code};\n"));
                    definitions.push_str(&format!("\tkey <UC{code}> {{\t[ {keysym:#x} ] }};\n"));
                }
            }
        }
        if !declarations.is_empty() {
            text = text.replacen(
                "\tminimum = 8;",
                &format!("\tminimum = 8;\n{declarations}"),
                1,
            );
            let at = text.find("\tmodifier_map ")?;
            text = format!("{}{definitions}{}", &text[..at], &text[at..]);
        }
        let name_end = text.find("xkb_keycodes \"")? + "xkb_keycodes \"".len();
        let name_end = name_end + text[name_end..].find('"')?;
        Some(format!(
            "{}{SCRATCH_MARK}{}",
            &text[..name_end],
            &text[name_end..]
        ))
    }
}

/// A key that can take another keysym: an existing one that has a single symbol, or a free key code
enum Slot {
    Repoint(String),
    Declare(u32),
}

/// Replaces the single symbol of the key
fn repoint(text: &str, name: &str, keysym: u32) -> Option<String> {
    let marker = format!("key <{name}> {{");
    let body_start = text.find(&marker)? + marker.len();
    let body = &text[body_start..];
    let list = find_symbol_list(&body[..body.find('}')?])?;
    Some(format!(
        "{} {keysym:#x} {}",
        &text[..body_start + list.start],
        &text[body_start + list.end..]
    ))
}

/// The name of the keycodes section, e.g. `evdev_aliases(qwerty)`
fn keycodes_name(text: &str) -> Option<&str> {
    let rest = text.split_once("xkb_keycodes \"")?.1;
    Some(rest.split_once('"')?.0)
}

/// The body of a top-level `name "..." { ... };` section
fn section<'a>(text: &'a str, name: &str) -> &'a str {
    let Some(start) = text.find(&format!("{name} \"")) else {
        return "";
    };
    let rest = &text[start..];
    rest.find("\n};").map_or(rest, |end| &rest[..end])
}

struct KeyCodes {
    by_name: std::collections::HashMap<String, u32>,
    maximum: u32,
}

fn key_codes(keycodes: &str) -> KeyCodes {
    let mut by_name = std::collections::HashMap::new();
    let mut maximum = 0;
    for line in keycodes.lines().map(str::trim) {
        if let Some(value) = line.strip_prefix("maximum = ") {
            maximum = value.trim_end_matches(';').parse().unwrap_or(0);
        } else if let Some((name, value)) = line
            .strip_prefix('<')
            .and_then(|l| l.split_once("> = "))
            .and_then(|(n, v)| Some((n, v.strip_suffix(';')?.parse::<u32>().ok()?)))
        {
            by_name.insert(name.to_owned(), value);
        }
    }
    KeyCodes { by_name, maximum }
}

/// The `key <NAME> { ... }` entries of a symbols section, as the name and the text in the braces
fn keys(symbols: &str) -> impl Iterator<Item = (&str, &str)> {
    symbols.split("key <").skip(1).filter_map(|entry| {
        let (name, rest) = entry.split_once("> {")?;
        Some((name, rest.split_once('}')?.0))
    })
}

/// The offsets inside the first symbol list of a key: the `[ ... ]` that follows `{` or `=`, not the group index of
/// `symbols[1]`
fn find_symbol_list(body: &str) -> Option<std::ops::Range<usize>> {
    let mut previous = '{';
    let mut start = None;
    for (i, c) in body.char_indices() {
        match (c, start) {
            ('[', None) if previous == '{' || previous == '=' => start = Some(i + 1),
            (']', Some(from)) => return Some(from..i),
            _ => {}
        }
        if !c.is_whitespace() {
            previous = c;
        }
    }
    None
}

/// The keysyms of the first symbol list of a key (its first group) that are numeric
fn first_levels(body: &str) -> Vec<u32> {
    find_symbol_list(body)
        .map(|list| {
            body[list]
                .split(',')
                .filter_map(|s| u32::from_str_radix(s.trim().strip_prefix("0x")?, 16).ok())
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEYMAP: &str = r#"xkb_keymap {
xkb_keycodes "evdev" {
	minimum = 8;
	maximum = 708;
	<AD01> = 24;
	<LFSH> = 50;
	<I128> = 368;
	<I129> = 369;
	<I130> = 370;
};
xkb_types "complete" {
};
xkb_symbols "pc_us_inet(evdev)" {
	key <AD01> {	[ 0x71, 0x51 ] };
	key <LFSH> {	[ 0xffe1 ] };
	key <I128> {	[ 0x1008ff4a ] };
	key <I129> {	[ 0xffae, 0xffae ] };
	key <I130> {
		type= "CTRL+ALT",
		symbols[1]= [ 0xffbe, 0xffbe, 0xffbe, 0xffbe, 0x1008fe01 ]
	};
	key <AB01> {	[ 0x7a, 0x5a, 0xe6, 0xc6 ] };
	modifier_map Shift { <LFSH> };
};
};
"#;

    #[test]
    fn finds_the_keysyms_of_the_first_three_levels() {
        let keymap = Keymap::parse(KEYMAP.into());
        assert!(keymap.has(0x71) && keymap.has(0x51));
        assert!(keymap.has(0x5a) && keymap.has(0xe6));
        // Level 3 is not reachable, nor is another keysym
        assert!(!keymap.has(0xc6));
        assert!(!keymap.has(0x0100_00e9));
        // The keys with the symbols in a `symbols[1]` list are found as well
        assert!(keymap.has(0xffbe));
    }

    #[test]
    fn repoints_a_single_level_key_that_is_written_with_its_type() {
        let text = KEYMAP.replace(
            "key <I128> {\t[ 0x1008ff4a ] };",
            "key <I128> {\n\t\ttype= \"ONE_LEVEL\",\n\t\tsymbols[1]= [ 0x1008ff4a ]\n\t};",
        );
        let text = Keymap::parse(text).with_scratch(&['日']).unwrap();
        assert!(text.contains(&format!("symbols[1]= [ {:#x} ]", scratch_keysym('日'))));
        assert!(Keymap::parse(text).has(scratch_keysym('日')));
    }

    #[test]
    fn recognizes_the_scratch_keys_that_an_earlier_helper_left() {
        let keymap = Keymap::parse(KEYMAP.into());
        assert!(!keymap.has_scratch());
        let left = keymap.with_scratch(&['日']).unwrap();
        assert!(Keymap::parse(left).has_scratch());
    }

    #[test]
    fn counts_the_existing_and_the_free_keys() {
        // One key has a single symbol in a scratch code (<I128>); the free codes 488..=550 below the maximum follow
        let keymap = Keymap::parse(KEYMAP.into());
        assert_eq!(keymap.capacity(), 1 + 63);
    }

    #[test]
    fn adds_a_scratch_key_for_every_character() {
        let keymap = Keymap::parse(KEYMAP.into());
        let text = keymap.with_scratch(&['日', 'é']).unwrap();
        // The existing key is repointed, a new one is declared
        assert!(text.contains(&format!("key <I128> {{\t[ {:#x} ]", scratch_keysym('日'))));
        assert!(text.contains("<UC550> = 550;"));
        assert!(text.contains(&format!(
            "key <UC550> {{\t[ {:#x} ] }};",
            scratch_keysym('é')
        )));
        // The result reads back with the new keysyms reachable
        let again = Keymap::parse(text);
        assert!(again.has(scratch_keysym('日')) && again.has(scratch_keysym('é')));
        assert!(!again.has(0x1008ff4a));
        assert!(again.has(0x71));
    }

    #[test]
    fn refuses_more_characters_than_it_has_keys() {
        let keymap = Keymap::parse(KEYMAP.into());
        let chars: Vec<char> = ('а'..).take(keymap.capacity() + 1).collect();
        assert!(keymap.with_scratch(&chars).is_none());
        assert!(keymap.with_scratch(&chars[1..]).is_some());
    }

    #[test]
    fn maps_characters_to_their_keysyms() {
        assert_eq!(keysym_of('a'), Some(0x61));
        assert_eq!(keysym_of('é'), Some(0xe9));
        assert_eq!(keysym_of('ж'), Some(0x6d6));
        assert_eq!(keysym_of('日'), Some(0x0100_65e5));
        assert_eq!(keysym_of('😀'), Some(0x0101_f600));
        assert_eq!(keysym_of('\n'), Some(0xff0d));
        assert_eq!(keysym_of('\0'), None);
    }
}
