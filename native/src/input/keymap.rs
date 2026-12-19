//! Reads the XKB keymap text that Mutter hands out and adds scratch keys to it, so that a character that no layout
//! key has can be typed by its keysym. Plain string work: no XKB library is needed.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use super::keys::layout_of_keymap;

const UNICODE_KEYSYM: u32 = 0x0100_0000;
/// Stands for a keysym of a keymap that is not known, which keeps the level of the others
const NO_SYMBOL: u32 = 0;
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
    /// What the letter, digit and punctuation keys say about the layout, for a keymap whose name does not
    layout: Option<String>,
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
        let mut first: HashMap<&str, Vec<u32>> = HashMap::new();
        for (name, body) in keys(symbols) {
            let levels = first_levels(body);
            reachable.extend(levels.iter().take(3).copied().filter(|&k| k != NO_SYMBOL));
            first.insert(name, levels.clone());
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
        let layout = layout_of_keymap(&text).or_else(|| layout_of_keys(symbols, &first));
        Self {
            text,
            reachable,
            slots,
            scratch,
            layout,
        }
    }

    /// The layout of the keymap: its XKB id by its name, e.g. `us` of `pc+us+inet(evdev)`, or, when the name tells nothing
    /// (`(unnamed)` or none), `us` if the keys are those of the US layout, else the name of its first group (`French`) or
    /// `other`; so only a comparison with `us` is meaningful
    pub fn layout(&self) -> Option<String> {
        self.layout.clone()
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
        let header = section_header(&text, "xkb_keycodes")?;
        Some(match header.name {
            Some(name) => format!("{}{SCRATCH_MARK}{}", &text[..name.end], &text[name.end..]),
            // A section without a name (`xkb_keycodes {`) gets the mark as its name
            None => format!(
                "{} \"{SCRATCH_MARK}\"{}",
                &text[..header.start + "xkb_keycodes".len()],
                &text[header.start + "xkb_keycodes".len()..]
            ),
        })
    }
}

/// A key that can take another keysym: an existing one that has a single symbol, or a free key code
enum Slot {
    Repoint(String),
    Declare(u32),
}

/// Replaces the single symbol of the key
fn repoint(text: &str, name: &str, keysym: u32) -> Option<String> {
    let marker = format!("key <{name}>");
    let after_name = text.find(&marker)? + marker.len();
    let brace = text[after_name..].find('{')?;
    if !text[after_name..after_name + brace].trim().is_empty() {
        return None;
    }
    let body_start = after_name + brace + 1;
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
    Some(&text[section_header(text, "xkb_keycodes")?.name?])
}

/// The body of a top-level `name "..." { ... };` section, or of `name { ... };` for one that has no name
fn section<'a>(text: &'a str, name: &str) -> &'a str {
    let Some(header) = section_header(text, name) else {
        return "";
    };
    let rest = &text[header.end..];
    rest.find("\n};").map_or(rest, |end| &rest[..end])
}

/// Where the head of a section `xkb_symbols "name" {` is
struct Header {
    /// The offset of the section keyword
    start: usize,
    /// The offsets of the name, without its quotes; None for a section that has none, which libxkbcommon writes bare
    name: Option<std::ops::Range<usize>>,
    /// The offset after the opening brace
    end: usize,
}

fn section_header(text: &str, keyword: &str) -> Option<Header> {
    let mut from = 0;
    while let Some(found) = text[from..].find(keyword) {
        let start = from + found;
        from = start + keyword.len();
        let mut at = from + (text[from..].len() - text[from..].trim_start().len());
        let mut name = None;
        if text[at..].starts_with('"') {
            let close = at + 1 + text[at + 1..].find('"')?;
            name = Some(at + 1..close);
            at = close + 1;
            at += text[at..].len() - text[at..].trim_start().len();
        }
        // Another word that starts with the keyword is not the section
        if text[at..].starts_with('{') && (at > from || name.is_some()) {
            return Some(Header {
                start,
                name,
                end: at + 1,
            });
        }
    }
    None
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
            .and_then(|l| l.split_once('>'))
            .and_then(|(n, v)| {
                let value = v.trim_start().strip_prefix('=')?.trim();
                Some((n, value.strip_suffix(';')?.trim_end().parse::<u32>().ok()?))
            })
        {
            by_name.insert(name.to_owned(), value);
        }
    }
    KeyCodes { by_name, maximum }
}

/// The `key <NAME> { ... }` entries of a symbols section, as the name and the text in the braces
fn keys(symbols: &str) -> impl Iterator<Item = (&str, &str)> {
    symbols.split("key <").skip(1).filter_map(|entry| {
        // libxkbcommon pads the name with spaces: `key <AD01>               {`
        let (name, rest) = entry.split_once('>')?;
        let body = rest.trim_start().strip_prefix('{')?;
        Some((name, body.split_once('}')?.0))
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

/// The keysyms of the first symbol list of a key (its first group); `NO_SYMBOL` stands for one that is not known, so
/// that the others keep their level
fn first_levels(body: &str) -> Vec<u32> {
    find_symbol_list(body)
        .map(|list| {
            body[list]
                .split(',')
                .map(|s| keysym_of_name(s.trim()).unwrap_or(NO_SYMBOL))
                .collect()
        })
        .unwrap_or_default()
}

/// The keysym of a name of a keymap: `0x71`, `U20AC` or one of the names of the keysym list (`q`, `exclam`, `eacute`).
/// libxkbcommon writes a keysym by its name if it has one, and as a number only if it has none.
fn keysym_of_name(name: &str) -> Option<u32> {
    if let Some(hex) = name.strip_prefix("0x") {
        return u32::from_str_radix(hex, 16).ok();
    }
    // `Udiaeresis` and `Ugrave` are names of the list, not code points
    if let Some(hex) = name
        .strip_prefix('U')
        .filter(|h| h.len() >= 4 && h.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        // As xkbcommon reads it: the Latin-1 characters are their own keysyms, the others are Unicode keysyms
        return match u32::from_str_radix(hex, 16).ok()? {
            c @ (0x20..=0x7e | 0xa0..=0xff) => Some(c),
            c @ 0x100..=0x10_ffff => Some(UNICODE_KEYSYM | c),
            _ => None,
        };
    }
    // The Unicode keysyms are a million values, which only a few layouts need, so their table is built last
    static LEGACY: OnceLock<HashMap<String, u32>> = OnceLock::new();
    static UNICODE: OnceLock<HashMap<String, u32>> = OnceLock::new();
    LEGACY
        .get_or_init(|| names_of((0x20..=0xffff_u32).chain(0x1008_fe00..=0x1008_ffff)))
        .get(name)
        .or_else(|| {
            UNICODE
                .get_or_init(|| names_of(UNICODE_KEYSYM + 0x100..=UNICODE_KEYSYM + 0x10_ffff))
                .get(name)
        })
        .copied()
}

/// The names of the keysyms that have one, as libxkbcommon writes them: xkeysym spells them `XK_q` and
/// `XF86XK_AudioMute`, libxkbcommon `q` and `XF86AudioMute`
fn names_of(keysyms: impl Iterator<Item = u32>) -> HashMap<String, u32> {
    keysyms
        .filter_map(|raw| {
            let name = xkeysym::Keysym::new(raw).name()?;
            let name = match name.strip_prefix("XF86XK_") {
                Some(vendor) => format!("XF86{vendor}"),
                None => name.strip_prefix("XK_")?.to_owned(),
            };
            Some((name, raw))
        })
        .collect()
}

/// The keys of the US layout with what they type unshifted and shifted
const US_KEYS: &[(&str, char, char)] = &[
    ("TLDE", '`', '~'),
    ("AE01", '1', '!'),
    ("AE02", '2', '@'),
    ("AE03", '3', '#'),
    ("AE04", '4', '$'),
    ("AE05", '5', '%'),
    ("AE06", '6', '^'),
    ("AE07", '7', '&'),
    ("AE08", '8', '*'),
    ("AE09", '9', '('),
    ("AE10", '0', ')'),
    ("AE11", '-', '_'),
    ("AE12", '=', '+'),
    ("AD01", 'q', 'Q'),
    ("AD02", 'w', 'W'),
    ("AD03", 'e', 'E'),
    ("AD04", 'r', 'R'),
    ("AD05", 't', 'T'),
    ("AD06", 'y', 'Y'),
    ("AD07", 'u', 'U'),
    ("AD08", 'i', 'I'),
    ("AD09", 'o', 'O'),
    ("AD10", 'p', 'P'),
    ("AD11", '[', '{'),
    ("AD12", ']', '}'),
    ("AC01", 'a', 'A'),
    ("AC02", 's', 'S'),
    ("AC03", 'd', 'D'),
    ("AC04", 'f', 'F'),
    ("AC05", 'g', 'G'),
    ("AC06", 'h', 'H'),
    ("AC07", 'j', 'J'),
    ("AC08", 'k', 'K'),
    ("AC09", 'l', 'L'),
    ("AC10", ';', ':'),
    ("AC11", '\'', '"'),
    ("BKSL", '\\', '|'),
    ("AB01", 'z', 'Z'),
    ("AB02", 'x', 'X'),
    ("AB03", 'c', 'C'),
    ("AB04", 'v', 'V'),
    ("AB05", 'b', 'B'),
    ("AB06", 'n', 'N'),
    ("AB07", 'm', 'M'),
    ("AB08", ',', '<'),
    ("AB09", '.', '>'),
    ("AB10", '/', '?'),
];

/// The layout from what the keys type: `us` if all keys of the US layout are there and type the same, else the name of
/// the first group (`French`), else `other`; None if the keymap has none of those keys, so that nothing is known
fn layout_of_keys(symbols: &str, first: &HashMap<&str, Vec<u32>>) -> Option<String> {
    if !US_KEYS.iter().any(|(name, ..)| first.contains_key(name)) {
        return None;
    }
    let is_us = US_KEYS.iter().all(|&(name, plain, shifted)| {
        first.get(name).is_some_and(|levels| {
            levels.get(..2)
                == Some(&[keysym_of(plain), keysym_of(shifted)].map(|k| k.unwrap_or(NO_SYMBOL)))
        })
    });
    if is_us {
        return Some("us".into());
    }
    let named = symbols
        .split_once("name[Group1]=\"")
        .and_then(|(_, rest)| rest.split_once('"'))
        .map(|(name, _)| name.to_owned())
        .filter(|name| !name.is_empty());
    Some(named.unwrap_or_else(|| "other".into()))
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

    /// A keymap with the keys of the US layout, written with the keysym names that libxkbcommon 1.7 writes
    fn us_keymap(symbols_name: &str, extra: &str) -> String {
        let keys: String = US_KEYS
            .iter()
            .map(|&(name, plain, shifted)| {
                let name_of = |c: char| match c {
                    'a'..='z' | 'A'..='Z' | '0'..='9' => c.to_string(),
                    '`' => "grave".into(),
                    '~' => "asciitilde".into(),
                    '!' => "exclam".into(),
                    _ => format!("U{:04X}", c as u32),
                };
                format!(
                    "\tkey <{name}> {{\n\t\tsymbols[Group1]= [ {}, {} ],\n\t\tsymbols[Group2]= [ {}, {} ]\n\t}};\n",
                    name_of(plain),
                    name_of(shifted),
                    name_of(plain),
                    name_of(shifted)
                )
            })
            .collect();
        format!(
            "xkb_keymap {{\nxkb_keycodes \"evdev\" {{\n\tminimum = 8;\n\tmaximum = 708;\n}};\nxkb_symbols \"{symbols_name}\" {{\n\tname[Group1]=\"English (US)\";\n{keys}{extra}}};\n}};\n"
        )
    }

    #[test]
    fn reads_the_keysyms_that_are_written_as_names() {
        let text = KEYMAP.replace(
            "key <AD01> {\t[ 0x71, 0x51 ] };",
            "key <AD01> {\n\t\tsymbols[Group1]= [ q, Q, exclam, eacute ]\n\t};",
        );
        let keymap = Keymap::parse(text);
        assert!(keymap.has(0x71) && keymap.has(0x51) && keymap.has(0x21));
        // Only the first three levels can be pressed
        assert!(!keymap.has(0xe9));
        assert!(Keymap::parse(us_keymap("(unnamed)", "")).has(0x61));
    }

    #[test]
    fn reaches_the_levels_that_follow_a_name_that_is_not_known() {
        let text = KEYMAP.replace(
            "key <AD01> {\t[ 0x71, 0x51 ] };",
            "key <AD01> {\n\t\tsymbols[Group1]= [ nonsense, Q, U20AC, eacute ]\n\t};",
        );
        let keymap = Keymap::parse(text);
        // Levels 1 and 2 are where the names say, though level 0 is unknown; level 3 is out of reach
        assert!(keymap.has(0x51) && keymap.has(0x0100_20ac));
        assert!(!keymap.has(0xe9));
        let none = Keymap::parse(KEYMAP.replace(
            "key <AD01> {\t[ 0x71, 0x51 ] };",
            "key <AD01> {\t[ NoSymbol, Q ] };",
        ));
        assert!(none.has(0x51) && !none.has(0));
    }

    #[test]
    fn resolves_the_names_of_the_keysym_list() {
        assert_eq!(keysym_of_name("eacute"), Some(0xe9));
        assert_eq!(keysym_of_name("Shift_L"), Some(0xffe1));
        assert_eq!(keysym_of_name("exclam"), Some(0x21));
        assert_eq!(keysym_of_name("XF86AudioMute"), Some(0x1008_ff12));
        assert_eq!(keysym_of_name("Wcircumflex"), Some(0x0100_0174));
        assert_eq!(keysym_of_name("Georgian_an"), Some(0x0100_10d0));
        assert_eq!(keysym_of_name("0x1008ff4a"), Some(0x1008_ff4a));
        assert_eq!(keysym_of_name("NoSymbol"), None);
        assert_eq!(keysym_of_name("nonsense"), None);
    }

    #[test]
    fn resolves_the_names_that_start_with_a_u() {
        // Names of the list, not code points
        assert_eq!(keysym_of_name("Udiaeresis"), Some(0xdc));
        assert_eq!(keysym_of_name("Ugrave"), Some(0xd9));
        assert_eq!(keysym_of_name("Ucircumflex"), Some(0xdb));
        // Code points, as xkbcommon reads them
        assert_eq!(keysym_of_name("U20AC"), Some(0x0100_20ac));
        assert_eq!(keysym_of_name("U005B"), Some(0x5b));
        assert_eq!(keysym_of_name("U0001"), None);
        let text = KEYMAP.replace(
            "key <AD01> {\t[ 0x71, 0x51 ] };",
            "key <AD01> {\t[ Udiaeresis, Ugrave ] };",
        );
        let keymap = Keymap::parse(text);
        assert!(keymap.has(0xdc) && keymap.has(0xd9));
    }

    #[test]
    fn keeps_the_level_of_a_key_whose_first_keysym_is_unknown() {
        let text = KEYMAP.replace(
            "key <I128> {\t[ 0x1008ff4a ] };",
            "key <I128> {\t[ NoSymbol, a ] };",
        );
        // The key has two levels, so it is not one that a scratch key can take
        assert_eq!(Keymap::parse(text).capacity(), 63);
    }

    #[test]
    fn names_the_us_layout_by_its_keys_when_the_keymap_has_no_name() {
        let keymap = Keymap::parse(us_keymap("(unnamed)", ""));
        assert_eq!(keymap.layout().as_deref(), Some("us"));
    }

    #[test]
    fn names_another_layout_by_its_first_group_when_the_keymap_has_no_name() {
        // AZERTY: the first key of the top row types a
        let text = us_keymap("(unnamed)", "").replace(
            "[ q, Q ],\n\t\tsymbols[Group2]= [ q, Q ]",
            "[ a, A ],\n\t\tsymbols[Group2]= [ a, A ]",
        );
        assert_eq!(
            Keymap::parse(text.clone()).layout().as_deref(),
            Some("English (US)")
        );
        let unnamed = text.replace("\tname[Group1]=\"English (US)\";\n", "");
        assert_eq!(Keymap::parse(unnamed).layout().as_deref(), Some("other"));
    }

    #[test]
    fn trusts_the_name_of_the_keymap_when_it_has_one() {
        let text = us_keymap("pc+de+inet(evdev)", "");
        assert_eq!(Keymap::parse(text).layout().as_deref(), Some("de"));
    }

    #[test]
    fn knows_no_layout_for_a_keymap_without_letter_keys() {
        let text = KEYMAP
            .replace(
                "xkb_symbols \"pc_us_inet(evdev)\"",
                "xkb_symbols \"(unnamed)\"",
            )
            .replace("key <AD01>", "key <I200>")
            .replace("key <AB01>", "key <I201>");
        assert_eq!(Keymap::parse(text).layout(), None);
    }

    #[test]
    fn reads_the_keys_and_codes_that_libxkbcommon_pads_with_spaces() {
        let text = KEYMAP
            .replace("<AD01> = 24;", "<AD01>               = 24;")
            .replace(
                "key <AD01> {\t[ 0x71, 0x51 ] };",
                "key <AD01>               {\n\t\tsymbols[Group1]= [ q, Q ]\n\t};",
            )
            .replace(
                "key <I128> {\t[ 0x1008ff4a ] };",
                "key <I128>               {\t[ 0x1008ff4a ] };",
            );
        let keymap = Keymap::parse(text);
        assert!(keymap.has(0x71) && keymap.has(0x51));
        // <I128> is a key with a single symbol, which a scratch key can take
        assert_eq!(keymap.capacity(), 1 + 63);
        let with = keymap.with_scratch(&['日']).unwrap();
        assert!(with.contains(&format!("{:#x}", scratch_keysym('日'))));
        assert!(Keymap::parse(with).has(scratch_keysym('日')));
    }

    /// libxkbcommon writes a section that has no name without one: `xkb_symbols {`
    fn without_names(text: &str) -> String {
        text.replace("xkb_keycodes \"evdev\" {", "xkb_keycodes {")
            .replace("xkb_symbols \"(unnamed)\" {", "xkb_symbols {")
            .replace("xkb_symbols \"pc_us_inet(evdev)\" {", "xkb_symbols {")
    }

    #[test]
    fn reads_the_sections_that_have_no_name() {
        let keymap = Keymap::parse(without_names(&us_keymap("(unnamed)", "")));
        assert!(keymap.has(0x71));
        // The keys are the US ones, so the layout comes from them
        assert_eq!(keymap.layout().as_deref(), Some("us"));
        let text = without_names(KEYMAP);
        assert!(text.contains("xkb_symbols {") && text.contains("xkb_keycodes {"));
        let keymap = Keymap::parse(text);
        assert!(keymap.has(0x71));
        assert_eq!(keymap.capacity(), 1 + 63);
    }

    #[test]
    fn marks_and_recognizes_the_scratch_keys_in_a_keymap_without_names() {
        let keymap = Keymap::parse(without_names(KEYMAP));
        assert!(!keymap.has_scratch());
        let left = keymap.with_scratch(&['日']).unwrap();
        assert!(left.contains(&format!("xkb_keycodes \"{SCRATCH_MARK}\" {{")));
        assert!(Keymap::parse(left).has_scratch());
    }

    #[test]
    fn does_not_take_another_word_for_a_section() {
        assert!(section_header("xkb_symbols_x { };", "xkb_symbols").is_none());
        assert!(section_header("xkb_symbols \"a\" { };", "xkb_symbols").is_some());
        assert!(section_header("xkb_symbols { };", "xkb_symbols").is_some());
    }
}
