/// Escapes a TEXT value: backslash, semicolon, comma and line breaks (RFC 5545 section 3.3.11).
pub fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(char) = chars.next() {
        match char {
            '\\' => out.push_str("\\\\"),
            ';' => out.push_str("\\;"),
            ',' => out.push_str("\\,"),
            '\n' => out.push_str("\\n"),
            '\r' => {
                if chars.peek() != Some(&'\n') {
                    out.push_str("\\n");
                }
            }
            _ => out.push(char),
        }
    }
    out
}

/// Reads a TEXT value. Unknown escapes (`\:` from some clients) keep the escaped character.
pub fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(char) = chars.next() {
        if char != '\\' {
            out.push(char);
            continue;
        }
        match chars.next() {
            Some('n' | 'N') => out.push('\n'),
            Some(other) => out.push(other),
            None => out.push('\\'),
        }
    }
    out
}

/// Splits a list value (`CATEGORIES:a,b\,c`) on unescaped commas and unescapes each item.
pub fn split_list(text: &str) -> Vec<String> {
    let mut items = Vec::new();
    let mut start = 0;
    let mut escaped = false;
    for (index, char) in text.char_indices() {
        match char {
            '\\' if !escaped => escaped = true,
            ',' if !escaped => {
                items.push(unescape(text.get(start..index).unwrap_or_default()));
                start = index + 1;
            }
            _ => escaped = false,
        }
    }
    items.push(unescape(text.get(start..).unwrap_or_default()));
    items.retain(|item| !item.trim().is_empty());
    items
}

/// Decodes a parameter value (RFC 6868: `^n`, `^^`, `^'`).
pub(crate) fn decode_param(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(char) = chars.next() {
        if char == '^' {
            match chars.peek() {
                Some('n') => {
                    out.push('\n');
                    chars.next();
                    continue;
                }
                Some('^') => {
                    out.push('^');
                    chars.next();
                    continue;
                }
                Some('\'') => {
                    out.push('"');
                    chars.next();
                    continue;
                }
                _ => {}
            }
        }
        out.push(char);
    }
    out
}

pub(crate) fn encode_param(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for char in text.chars() {
        match char {
            '^' => out.push_str("^^"),
            '\n' => out.push_str("^n"),
            '"' => out.push_str("^'"),
            _ => out.push(char),
        }
    }
    out
}
