//! Hrefs as servers write them: absolute paths or full URLs, percent-encoded in different
//! ways. `canonical` gives one form per resource, so lists from different requests compare.

/// Bytes kept as they are in a canonical path: RFC 3986 unreserved characters and `/`.
fn keep(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/')
}

/// The path of `href` without scheme, host, query or fragment, decoded and encoded again
/// with every byte but unreserved ones and `/` as `%XX` (upper case).
pub fn canonical(href: &str) -> String {
    let path = strip_origin(href.trim());
    let path = path.split(['?', '#']).next().unwrap_or_default();
    encode(&decode(path))
}

/// Resolve an href only within the configured account origin, before canonicalizing its path.
pub fn join(base: &str, href: &str) -> Result<String, crate::CaldavError> {
    let invalid = || crate::CaldavError::xml("invalid calendar address");
    if [base, href]
        .iter()
        .any(|value| value.contains('\\') || value.contains(char::is_control))
    {
        return Err(invalid());
    }
    let base = url::Url::parse(base).map_err(|_| invalid())?;
    let target = base.join(href.trim()).map_err(|_| invalid())?;
    if !matches!(base.scheme(), "https" | "http")
        || !base.has_host()
        || !base.username().is_empty()
        || base.password().is_some()
        || !target.username().is_empty()
        || target.password().is_some()
        || !matches!(target.scheme(), "https" | "http")
        || target.origin() != base.origin()
    {
        return Err(crate::CaldavError::xml(
            "calendar address must stay on the configured server",
        ));
    }
    Ok(target.into())
}

/// The href of a new resource for a task in the calendar at `collection`: the task id with
/// `.ics`, encoded.
pub fn resource(collection: &str, id: &str) -> String {
    let mut base = canonical(collection);
    if !base.ends_with('/') {
        base.push('/');
    }
    format!("{base}{}.ics", encode(id.replace('/', "-").as_bytes()))
}

/// The href of a new calendar for a project in the calendar home set at `home`: the project id
/// as one encoded segment, with a trailing `/`. An id that would read as `.` or `..` (or is
/// empty) becomes `project`, so the href never leaves the home set.
pub fn collection(home: &str, id: &str) -> String {
    let mut base = canonical(home);
    if !base.ends_with('/') {
        base.push('/');
    }
    let segment = id.replace('/', "-");
    let segment = if segment.bytes().all(|byte| byte == b'.') {
        "project".to_owned()
    } else {
        segment
    };
    format!("{base}{}/", encode(segment.as_bytes()))
}

fn strip_origin(href: &str) -> &str {
    match href.find("://") {
        Some(scheme) => {
            let rest = href.get(scheme + 3..).unwrap_or_default();
            rest.find('/')
                .and_then(|slash| rest.get(slash..))
                .unwrap_or("/")
        }
        None => href,
    }
}

fn decode(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && let Some(hex) = text.get(index + 1..index + 3)
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            out.push(byte);
            index += 3;
            continue;
        }
        out.push(bytes[index]);
        index += 1;
    }
    out
}

fn encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    for &byte in bytes {
        if keep(byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
