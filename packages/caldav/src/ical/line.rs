use crate::ical::text::{decode_param, encode_param};

/// Longest line, in octets, without the line break (RFC 5545 section 3.1).
const LINE_OCTETS: usize = 75;

/// A property parameter with its values, unquoted and decoded (RFC 6868).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Param {
    pub name: String,
    pub values: Vec<String>,
}

/// One content line: `NAME;PARAM=value:value`.
///
/// `value` is the raw value text, still escaped as on the wire. `raw` holds the folded lines
/// the property was read from; the printer writes them as they were. A property built in code
/// has no `raw` and is folded when printed.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Property {
    pub name: String,
    pub params: Vec<Param>,
    pub value: String,
    pub(crate) raw: Option<String>,
}

impl Property {
    pub fn new(name: &str, value: impl Into<String>) -> Self {
        Self {
            name: name.to_owned(),
            params: Vec::new(),
            value: value.into(),
            raw: None,
        }
    }

    pub fn param(mut self, name: &str, value: &str) -> Self {
        self.params.push(Param {
            name: name.to_owned(),
            values: vec![value.to_owned()],
        });
        self
    }

    pub fn is(&self, name: &str) -> bool {
        self.name.eq_ignore_ascii_case(name)
    }

    /// The first value of a parameter, by name, ignoring case.
    pub fn get(&self, name: &str) -> Option<&str> {
        self.params
            .iter()
            .find(|param| param.name.eq_ignore_ascii_case(name))
            .and_then(|param| param.values.first())
            .map(String::as_str)
    }

    /// Reads one unfolded content line; `raw` is the folded text it came from. A line without
    /// a `:` is kept as a nameless property so it is written back as it was.
    pub(crate) fn read(line: &str, raw: String) -> Self {
        match split(line) {
            Some((name, params, value)) => Self {
                name,
                params,
                value,
                raw: Some(raw),
            },
            None => Self {
                name: String::new(),
                params: Vec::new(),
                value: line.to_owned(),
                raw: Some(raw),
            },
        }
    }

    /// The property folded into lines, each ending with CRLF.
    pub(crate) fn write(&self, out: &mut String) {
        if let Some(raw) = &self.raw {
            out.push_str(raw);
            out.push_str("\r\n");
            return;
        }
        let mut line = self.name.clone();
        for param in &self.params {
            line.push(';');
            line.push_str(&param.name);
            line.push('=');
            let values: Vec<String> = param.values.iter().map(|value| quote(value)).collect();
            line.push_str(&values.join(","));
        }
        line.push(':');
        line.push_str(&self.value);
        fold(&line, out);
    }
}

fn quote(value: &str) -> String {
    let encoded = encode_param(value);
    if encoded.contains([':', ';', ',']) {
        format!("\"{encoded}\"")
    } else {
        encoded
    }
}

/// Splits `NAME;P=a,"b";Q=c:value` outside of quotes.
fn split(line: &str) -> Option<(String, Vec<Param>, String)> {
    let end = line.find([';', ':'])?;
    let (name, mut rest) = line.split_at_checked(end)?;
    let mut params = Vec::new();
    while let Some(after) = rest.strip_prefix(';') {
        let equals = after.find(['=', ':', ';'])?;
        let (param, remainder) = after.split_at_checked(equals)?;
        let Some(remainder) = remainder.strip_prefix('=') else {
            // A parameter without a value: keep its name.
            params.push(Param {
                name: param.to_owned(),
                values: Vec::new(),
            });
            rest = remainder;
            continue;
        };
        let (values, remainder) = values(remainder)?;
        params.push(Param {
            name: param.to_owned(),
            values,
        });
        rest = remainder;
    }
    let value = rest.strip_prefix(':')?;
    Some((name.to_owned(), params, value.to_owned()))
}

/// Reads parameter values up to the next unquoted `;` or `:`.
fn values(text: &str) -> Option<(Vec<String>, &str)> {
    let mut values = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for (index, char) in text.char_indices() {
        match char {
            '"' => quoted = !quoted,
            ',' if !quoted => values.push(decode_param(&std::mem::take(&mut current))),
            ';' | ':' if !quoted => {
                values.push(decode_param(&current));
                return Some((values, text.get(index..)?));
            }
            _ => current.push(char),
        }
    }
    None
}

/// Folds a line at 75 octets without splitting a UTF-8 character; continuation lines start
/// with a space, which counts toward their 75.
fn fold(line: &str, out: &mut String) {
    let mut limit = LINE_OCTETS;
    let mut used = 0;
    for char in line.chars() {
        let width = char.len_utf8();
        if used + width > limit {
            out.push_str("\r\n ");
            limit = LINE_OCTETS - 1;
            used = 0;
        }
        out.push(char);
        used += width;
    }
    out.push_str("\r\n");
}
