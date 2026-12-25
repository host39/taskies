const HEAD: &str = r#"<?xml version="1.0" encoding="utf-8"?>"#;

/// `PROPFIND` (`Depth: 0`) on the account URL: the principal of the signed-in user.
pub fn principal() -> String {
    format!(
        r#"{HEAD}<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>"#
    )
}

/// `PROPFIND` (`Depth: 0`) on the principal: where the user's calendars live.
pub fn home() -> String {
    format!(
        r#"{HEAD}<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/><d:current-user-principal/></d:prop></d:propfind>"#
    )
}

/// `PROPFIND` (`Depth: 1`) on the calendar home set: each calendar with its name, color,
/// component types, and change markers. Also works with `Depth: 0` on one calendar, to check
/// its `getctag` and `sync-token` before a sync.
pub fn calendars() -> String {
    format!(
        r#"{HEAD}<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:a="http://apple.com/ns/ical/"><d:prop><d:resourcetype/><d:displayname/><c:supported-calendar-component-set/><cs:getctag/><d:sync-token/><a:calendar-color/><d:current-user-privilege-set/></d:prop></d:propfind>"#
    )
}

/// `PROPFIND` (`Depth: 1`) on a calendar: the ETag of every resource, for servers without
/// `sync-collection`.
pub fn etags() -> String {
    format!(
        r#"{HEAD}<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/></d:prop></d:propfind>"#
    )
}

/// `REPORT` (`Depth: 0`, RFC 6578 says the header must be absent or 0) on a calendar: what
/// changed since `token`, or everything without one.
pub fn sync_collection(token: Option<&str>) -> String {
    let token = escape(token.unwrap_or_default());
    format!(
        r#"{HEAD}<d:sync-collection xmlns:d="DAV:"><d:sync-token>{token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>"#
    )
}

/// `REPORT` (`Depth: 1`) on a calendar: the data and ETag of the resources at `hrefs`.
/// Servers answer about 100 to 1,000 hrefs per request; send larger sets in batches.
pub fn multiget(hrefs: &[String]) -> String {
    let hrefs: String = hrefs
        .iter()
        .map(|href| format!("<d:href>{}</d:href>", escape(href)))
        .collect();
    format!(
        r#"{HEAD}<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop>{hrefs}</c:calendar-multiget>"#
    )
}

/// `MKCALENDAR` (RFC 4791) at a new collection href ([`crate::dav::collection`]): a task
/// calendar named `name`, with `color` (`#RRGGBB`, written with Apple's alpha) when it is one,
/// that holds only `VTODO`s. The server answers `201 Created`.
pub fn mkcalendar(name: &str, color: Option<&str>) -> String {
    let name = escape(name.trim());
    let color = color.and_then(apple_color).unwrap_or_default();
    format!(
        r#"{HEAD}<c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop><d:displayname>{name}</d:displayname>{color}<c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>"#
    )
}

/// `PROPPATCH` (RFC 4918) on a calendar: sets its `displayname` to `name` and its
/// `calendar-color` to `color` (`#RRGGBB`, written with Apple's alpha), each only when given;
/// a color that is not one is left out. The server answers `207 Multi-Status` with a status per
/// property ([`crate::dav::refused`]).
pub fn proppatch(name: Option<&str>, color: Option<&str>) -> String {
    let name = name
        .map(|name| format!("<d:displayname>{}</d:displayname>", escape(name.trim())))
        .unwrap_or_default();
    let color = color.and_then(apple_color).unwrap_or_default();
    format!(
        r#"{HEAD}<d:propertyupdate xmlns:d="DAV:" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop>{name}{color}</d:prop></d:set></d:propertyupdate>"#
    )
}

/// `<a:calendar-color>` for a `#RRGGBB` color, none for anything else.
fn apple_color(color: &str) -> Option<String> {
    let color = color.trim();
    let valid = color.len() == 7
        && color.starts_with('#')
        && color.as_bytes().iter().skip(1).all(u8::is_ascii_hexdigit);
    valid.then(|| {
        format!(
            "<a:calendar-color>{}FF</a:calendar-color>",
            color.to_ascii_uppercase()
        )
    })
}

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for char in text.chars() {
        match char {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(char),
        }
    }
    out
}
