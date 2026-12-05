pub fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x20000..=0x2A6DF
            | 0x3040..=0x309F
            | 0x30A0..=0x30FF
            | 0xAC00..=0xD7AF
    )
}

pub fn is_cjk_punct(c: char) -> bool {
    matches!(c as u32, 0x2000..=0x206F | 0x3000..=0x303F | 0xFF00..=0xFFEF)
}

pub fn reading_minutes(text: &str) -> u32 {
    let mut cjk = 0usize;
    let mut rest = String::with_capacity(text.len());
    for c in text.chars() {
        if is_cjk(c) {
            cjk += 1;
            rest.push(' ');
        } else if is_cjk_punct(c) {
            rest.push(' ');
        } else {
            rest.push(c);
        }
    }
    let words = rest.split_whitespace().count();
    let mins = (words as f64 / 240.0 + cjk as f64 / 400.0).round();
    mins.max(1.0) as u32
}

pub fn count_words(text: &str) -> usize {
    let mut cjk = 0usize;
    let mut rest = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c as u32, 0x3400..=0x9FFF | 0xF900..=0xFAFF) {
            cjk += 1;
            rest.push(' ');
        } else {
            rest.push(c);
        }
    }
    cjk + rest.split_whitespace().count()
}

pub fn fold_ascii(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        let folded = match c {
            'À'..='Å' | 'à'..='å' => Some('a'),
            'Ç' | 'ç' => Some('c'),
            'È'..='Ë' | 'è'..='ë' => Some('e'),
            'Ì'..='Ï' | 'ì'..='ï' => Some('i'),
            'Ñ' | 'ñ' => Some('n'),
            'Ò'..='Ö' | 'Ø' | 'ò'..='ö' | 'ø' => Some('o'),
            'Ù'..='Ü' | 'ù'..='ü' => Some('u'),
            'Ý' | 'ý' | 'ÿ' => Some('y'),
            'Ł' | 'ł' => Some('l'),
            _ if c.is_ascii_alphanumeric() => Some(c.to_ascii_lowercase()),
            _ => None,
        };
        if let Some(ch) = folded {
            out.push(ch);
        }
    }
    out
}

pub fn decode_basic_xml_entities(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
}
