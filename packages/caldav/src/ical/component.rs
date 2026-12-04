use crate::error::CaldavError;
use crate::ical::line::Property;

/// A component (`VCALENDAR`, `VTODO`, `VALARM`, `VTIMEZONE`, ...) with its properties and
/// sub-components in the order they were read.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Component {
    /// The name as written after `BEGIN:`.
    pub name: String,
    pub properties: Vec<Property>,
    pub components: Vec<Component>,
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
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut stack: Vec<Component> = Vec::new();
    let mut root: Option<Component> = None;
    for (line, raw) in unfold(text) {
        if let Some(name) = keyword(&line, "BEGIN") {
            stack.push(Component::new(name));
            continue;
        }
        if keyword(&line, "END").is_some() {
            let Some(done) = stack.pop() else {
                return Err(CaldavError::calendar("END without BEGIN"));
            };
            match stack.last_mut() {
                Some(parent) => parent.components.push(done),
                None => {
                    root = Some(done);
                    break;
                }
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
fn unfold(text: &str) -> Vec<(String, String)> {
    let mut lines: Vec<(String, String)> = Vec::new();
    for physical in text.split('\n') {
        let physical = physical.strip_suffix('\r').unwrap_or(physical);
        if physical.is_empty() {
            continue;
        }
        if let Some(rest) = physical.strip_prefix([' ', '\t'])
            && let Some((line, raw)) = lines.last_mut()
        {
            line.push_str(rest);
            raw.push_str("\r\n");
            raw.push_str(physical);
            continue;
        }
        lines.push((physical.to_owned(), physical.to_owned()));
    }
    lines
}
