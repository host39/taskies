use std::collections::BTreeSet;
use std::ops::Range;

use crate::error::CaldavError;
use crate::ical::line::Property;

/// A component (`VCALENDAR`, `VTODO`, `VALARM`, `VTIMEZONE`, ...) with its properties and
/// sub-components in the order they were read.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Component {
    /// The name as written after `BEGIN:`.
    pub name: String,
    pub properties: Vec<Property>,
    pub components: Vec<Self>,
}

impl Component {
    pub fn new(name: &str) -> Self {
        Self {
            name: name.to_owned(),
            properties: Vec::new(),
            components: Vec::new(),
        }
    }

    pub fn is(&self, name: &str) -> bool {
        self.name.eq_ignore_ascii_case(name)
    }

    /// The first property with this name.
    pub fn property(&self, name: &str) -> Option<&Property> {
        self.properties.iter().find(|property| property.is(name))
    }

    /// The first property with this name, its value unescaped as TEXT.
    pub fn text(&self, name: &str) -> Option<String> {
        self.property(name)
            .map(|property| crate::ical::unescape(&property.value))
    }

    pub fn push(mut self, property: Property) -> Self {
        self.properties.push(property);
        self
    }
}

/// Reads an iCalendar object. Accepts CRLF or LF line ends, tabs or spaces as fold markers,
/// a byte order mark, and blank lines. The result is the outermost component (`VCALENDAR`).
pub fn parse(text: &str) -> Result<Component, CaldavError> {
    let mut stack: Vec<Component> = Vec::new();
    let mut root: Option<Component> = None;
    for (line, raw, _) in unfold(text) {
        if let Some(name) = keyword(&line, "BEGIN") {
            stack.push(Component::new(name));
            continue;
        }
        if keyword(&line, "END").is_some() {
            let Some(done) = stack.pop() else {
                return Err(CaldavError::calendar("END without BEGIN"));
            };
            if let Some(parent) = stack.last_mut() {
                parent.components.push(done);
            } else {
                root = Some(done);
                break;
            }
            continue;
        }
        if let Some(current) = stack.last_mut() {
            current.properties.push(Property::read(&line, raw));
        }
    }
    root.ok_or_else(|| {
        if stack.is_empty() {
            CaldavError::calendar("no BEGIN:VCALENDAR found")
        } else {
            CaldavError::calendar("the data ends before END:VCALENDAR")
        }
    })
}

/// Writes a component with CRLF line ends, folding new lines at 75 octets.
pub fn print(component: &Component) -> String {
    let mut out = String::new();
    write(component, &mut out);
    out
}

fn write(component: &Component, out: &mut String) {
    out.push_str("BEGIN:");
    out.push_str(&component.name);
    out.push_str("\r\n");
    for property in &component.properties {
        property.write(out);
    }
    for child in &component.components {
        write(child, out);
    }
    out.push_str("END:");
    out.push_str(&component.name);
    out.push_str("\r\n");
}

/// `BEGIN:VTODO` gives `VTODO` for the keyword `BEGIN`.
fn keyword<'a>(line: &'a str, word: &str) -> Option<&'a str> {
    let (name, value) = line.split_once(':')?;
    name.trim().eq_ignore_ascii_case(word).then(|| value.trim())
}

/// Logical lines with the physical lines (joined with CRLF) each was read from.
fn unfold(text: &str) -> Vec<(String, String, Range<usize>)> {
    let source = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut offset = text.len() - source.len();
    let mut lines: Vec<(String, String, Range<usize>)> = Vec::new();
    for physical in source.split_inclusive('\n') {
        let start = offset;
        offset += physical.len();
        let physical = physical.strip_suffix('\n').unwrap_or(physical);
        let physical = physical.strip_suffix('\r').unwrap_or(physical);
        if physical.is_empty() {
            continue;
        }
        if let Some(rest) = physical.strip_prefix([' ', '\t'])
            && let Some((line, raw, span)) = lines.last_mut()
        {
            span.end = offset;
            line.push_str(rest);
            raw.push_str("\r\n");
            raw.push_str(physical);
            continue;
        }
        lines.push((physical.to_owned(), physical.to_owned(), start..offset));
    }
    lines
}

/// Splice direct children of one top-level component. For an alarm-only edit keep the source
/// spelling, folds, line endings and blank lines outside the changed blocks, even on a retry.
pub(crate) fn edit_children(
    text: &str,
    parent: usize,
    remove: &BTreeSet<usize>,
    append: &[Component],
) -> Result<String, CaldavError> {
    let mut out = String::new();
    let original = |range: Range<usize>| {
        text.get(range)
            .ok_or_else(|| CaldavError::calendar("invalid component offsets"))
    };
    let (mut depth, mut index, mut child, mut cursor) = (0_usize, 0, 0, 0);
    for (line, _, span) in unfold(text) {
        if keyword(&line, "BEGIN").is_some() {
            if depth == 2 && index == parent && remove.contains(&child) {
                out.push_str(original(cursor..span.start)?);
            }
            depth += 1;
        } else if keyword(&line, "END").is_some() {
            if depth == 2 {
                if index == parent {
                    out.push_str(original(cursor..span.start)?);
                    for component in append {
                        write(component, &mut out);
                    }
                    out.push_str(original(span.start..text.len())?);
                    return Ok(out);
                }
                index += 1;
            } else if depth == 3 && index == parent {
                if remove.contains(&child) {
                    cursor = span.end;
                }
                child += 1;
            }
            depth = depth.saturating_sub(1);
        }
    }
    Err(CaldavError::calendar("missing task component"))
}
