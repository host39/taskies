use roxmltree::Document;

use crate::dav::{
    calendars, canonical, collection, condition, etags, home, is_token_invalid, join, mkcalendar,
    multiget, parse, principal, proppatch, refused, resource, sync_collection,
};

const PRINCIPAL: &str = r#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns">
  <d:response>
    <d:href>/remote.php/dav/</d:href>
    <d:propstat>
      <d:prop><d:current-user-principal><d:href>/remote.php/dav/principals/users/alex/</d:href></d:current-user-principal></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>"#;

// iCloud answers with a default namespace and its own prefixes.
const HOME: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<multistatus xmlns="DAV:">
  <response>
    <href>/123456789/principal/</href>
    <propstat>
      <prop>
        <calendar-home-set xmlns="urn:ietf:params:xml:ns:caldav"><href xmlns="DAV:">https://p42-caldav.icloud.com:443/123456789/calendars/</href></calendar-home-set>
      </prop>
      <status>HTTP/1.1 200 OK</status>
    </propstat>
    <propstat>
      <prop><current-user-principal/></prop>
      <status>HTTP/1.1 404 Not Found</status>
    </propstat>
  </response>
</multistatus>"#;

const CALENDARS: &str = r##"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:x1="http://apple.com/ns/ical/">
  <d:response>
    <d:href>/remote.php/dav/calendars/alex/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/remote.php/dav/calendars/alex/tasks/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><cal:calendar/></d:resourcetype>
        <d:displayname>Tasks &amp; chores</d:displayname>
        <cal:supported-calendar-component-set><cal:comp name="VTODO"/></cal:supported-calendar-component-set>
        <cs:getctag>http://sabre.io/ns/sync/42</cs:getctag>
        <d:sync-token>http://sabre.io/ns/sync/42</d:sync-token>
        <x1:calendar-color>#0082C9FF</x1:calendar-color>
        <d:current-user-privilege-set><d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/remote.php/dav/calendars/alex/personal/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><cal:calendar/></d:resourcetype>
        <d:displayname>Personal</d:displayname>
        <cal:supported-calendar-component-set><cal:comp name="VEVENT"/></cal:supported-calendar-component-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/remote.php/dav/calendars/alex/shared_by_sam/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><cal:calendar/></d:resourcetype>
        <d:current-user-privilege-set><d:privilege><d:read/></d:privilege></d:current-user-privilege-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
    <d:propstat>
      <d:prop><d:displayname/><cs:getctag/></d:prop>
      <d:status>HTTP/1.1 404 Not Found</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>"##;

// Radicale's sync-collection answer: a changed resource, a removed one, the new token.
const SYNC: &str = r#"<?xml version='1.0' encoding='utf-8'?>
<multistatus xmlns="DAV:">
  <response>
    <href>/alex/tasks/a%40b.ics</href>
    <propstat><prop><getetag>"e2"</getetag></prop><status>HTTP/1.1 200 OK</status></propstat>
  </response>
  <response>
    <href>/alex/tasks/gone.ics</href>
    <status>HTTP/1.1 404 Not Found</status>
  </response>
  <sync-token>http://radicale.org/ns/sync/9f3b</sync-token>
</multistatus>"#;

const MULTIGET: &str = r#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/alex/tasks/one.ics</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>"abc"</d:getetag>
        <cal:calendar-data><![CDATA[BEGIN:VCALENDAR
BEGIN:VTODO
UID:one
SUMMARY:x < y & z
END:VTODO
END:VCALENDAR
]]></cal:calendar-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/alex/tasks/two.ics</d:href>
    <d:propstat>
      <d:prop><d:getetag>W/"def"</d:getetag><cal:calendar-data>BEGIN:VCALENDAR&#13;
END:VCALENDAR&#13;
</cal:calendar-data></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/alex/tasks/missing.ics</d:href>
    <d:status>HTTP/1.1 404 Not Found</d:status>
  </d:response>
</d:multistatus>"#;

#[test]
fn bodies_are_well_formed() {
    let hrefs = vec!["/a/b&c.ics".to_owned(), "/a/d.ics".to_owned()];
    for body in [
        principal(),
        home(),
        calendars(),
        etags(),
        sync_collection(None),
        sync_collection(Some("http://x/sync?a=1&b=2")),
        multiget(&hrefs),
        mkcalendar("Home & <Garden>", Some("#4073ff")),
        mkcalendar("", None),
    ] {
        Document::parse(&body).unwrap_or_else(|error| panic!("{error}: {body}"));
    }
    assert!(multiget(&hrefs).contains("<d:href>/a/b&amp;c.ics</d:href><d:href>/a/d.ics</d:href>"));
    assert!(sync_collection(None).contains("<d:sync-token></d:sync-token>"));
    assert!(calendars().contains("<c:supported-calendar-component-set/>"));
}

#[test]
fn reads_the_principal_and_home() {
    assert_eq!(
        parse(PRINCIPAL).expect("parses").principal().as_deref(),
        Some("/remote.php/dav/principals/users/alex/")
    );
    let home = parse(HOME).expect("parses");
    assert_eq!(
        home.home().as_deref(),
        Some("https://p42-caldav.icloud.com:443/123456789/calendars/")
    );
    // A property answered with 404 is absent.
    assert_eq!(home.principal(), None);
}

#[test]
fn lists_only_task_calendars() {
    let calendars = parse(CALENDARS).expect("parses").calendars();
    assert_eq!(calendars.len(), 2);
    let tasks = &calendars[0];
    assert_eq!(tasks.href, "/remote.php/dav/calendars/alex/tasks/");
    assert_eq!(tasks.name, "Tasks & chores");
    assert_eq!(tasks.color.as_deref(), Some("#0082C9"));
    assert_eq!(tasks.ctag.as_deref(), Some("http://sabre.io/ns/sync/42"));
    assert_eq!(
        tasks.sync_token.as_deref(),
        Some("http://sabre.io/ns/sync/42")
    );
    assert!(!tasks.read_only);
    // No component set means every type; no name falls back to the path.
    let shared = &calendars[1];
    assert_eq!(shared.name, "shared_by_sam");
    assert!(shared.read_only);
    assert_eq!(shared.ctag, None);
}

#[test]
fn reads_a_sync_collection_report() {
    let report = parse(SYNC).expect("parses");
    assert_eq!(
        report.sync_token.as_deref(),
        Some("http://radicale.org/ns/sync/9f3b")
    );
    assert_eq!(report.responses.len(), 2);
    assert_eq!(report.responses[0].etag.as_deref(), Some("\"e2\""));
    assert_eq!(report.responses[0].status, None);
    assert_eq!(report.responses[1].status, Some(404));
}

#[test]
fn reads_calendar_data_from_cdata_and_entities() {
    let answer = parse(MULTIGET).expect("parses");
    let one = answer.responses[0].data.as_deref().expect("data");
    assert!(one.starts_with("BEGIN:VCALENDAR\nBEGIN:VTODO\n"));
    assert!(one.contains("SUMMARY:x < y & z\n"));
    assert_eq!(answer.responses[1].etag.as_deref(), Some("W/\"def\""));
    assert_eq!(
        answer.responses[1].data.as_deref(),
        Some("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n")
    );
    assert_eq!(answer.responses[2].status, Some(404));
    assert_eq!(answer.responses[2].data, None);
}

#[test]
fn rejects_other_xml() {
    assert!(parse("<html/>").is_err());
    assert!(parse("not xml").is_err());
}

#[test]
fn spots_an_invalid_sync_token() {
    let body = r#"<?xml version="1.0"?><d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>"#;
    assert!(is_token_invalid(body));
    assert!(!is_token_invalid(
        r#"<d:error xmlns:d="DAV:"><d:need-privileges/></d:error>"#
    ));
    assert!(is_token_invalid("<broken valid-sync-token"));
}

#[test]
fn canonical_hrefs_compare_across_encodings() {
    assert_eq!(canonical("/alex/tasks/a%40b.ics"), "/alex/tasks/a%40b.ics");
    assert_eq!(canonical("/alex/tasks/a@b.ics"), "/alex/tasks/a%40b.ics");
    assert_eq!(
        canonical("https://dav.example.com:8443/alex/tasks/a%40b.ics"),
        "/alex/tasks/a%40b.ics"
    );
    assert_eq!(canonical("/alex/My%20Tasks/"), canonical("/alex/My Tasks/"));
    assert_eq!(canonical("/alex/caf%c3%a9.ics?x=1"), "/alex/caf%C3%A9.ics");
    assert_eq!(canonical("https://dav.example.com"), "/");
}

#[test]
fn joins_hrefs_to_the_request_url() {
    let base = "https://dav.example.com/remote.php/dav/calendars/alex/";
    assert_eq!(
        join(base, "/remote.php/dav/x.ics").expect("absolute path"),
        "https://dav.example.com/remote.php/dav/x.ics"
    );
    assert_eq!(
        join(base, "tasks/").expect("relative path"),
        "https://dav.example.com/remote.php/dav/calendars/alex/tasks/"
    );
    assert_eq!(
        join(base, "https://DAV.example.com:443/a").expect("same origin"),
        "https://dav.example.com/a"
    );
    assert_eq!(
        join("https://dav.example.com", "/a").expect("root"),
        "https://dav.example.com/a"
    );
}

#[test]
fn names_new_resources_after_the_task() {
    assert_eq!(resource("/alex/tasks/", "t1"), "/alex/tasks/t1.ics");
    assert_eq!(resource("/alex/tasks", "a b/c"), "/alex/tasks/a%20b-c.ics");
}

#[test]
fn makes_task_calendars() {
    let body = mkcalendar("  Home & <Garden> ", Some("#4073ff"));
    let document = Document::parse(&body).expect("xml");
    let root = document.root_element();
    assert_eq!(root.tag_name().name(), "mkcalendar");
    assert_eq!(
        root.tag_name().namespace(),
        Some("urn:ietf:params:xml:ns:caldav")
    );
    let text = |name: &str| {
        document
            .descendants()
            .find(|node| node.tag_name().name() == name)
            .and_then(|node| node.text())
            .map(str::to_owned)
    };
    assert_eq!(text("displayname").as_deref(), Some("Home & <Garden>"));
    assert_eq!(text("calendar-color").as_deref(), Some("#4073FFFF"));
    let components: Vec<&str> = document
        .descendants()
        .filter(|node| node.tag_name().name() == "comp")
        .filter_map(|node| node.attribute("name"))
        .collect();
    assert_eq!(components, vec!["VTODO"]);
    // Anything but `#RRGGBB` is left out rather than sent.
    for color in [None, Some("blue"), Some("#12345"), Some("#GGGGGG")] {
        assert!(
            !mkcalendar("Work", color).contains("calendar-color"),
            "{color:?}"
        );
    }
}

#[test]
fn renames_and_recolors_calendars() {
    let body = proppatch(Some("  Home & <Garden> "), Some("#4073ff"));
    let document = Document::parse(&body).expect("xml");
    let root = document.root_element();
    assert_eq!(root.tag_name().name(), "propertyupdate");
    assert_eq!(root.tag_name().namespace(), Some("DAV:"));
    let text = |name: &str| {
        document
            .descendants()
            .find(|node| node.tag_name().name() == name)
            .and_then(|node| node.text())
            .map(str::to_owned)
    };
    assert_eq!(text("displayname").as_deref(), Some("Home & <Garden>"));
    assert_eq!(text("calendar-color").as_deref(), Some("#4073FFFF"));
    assert_eq!(
        document
            .descendants()
            .find(|node| node.tag_name().name() == "calendar-color")
            .and_then(|node| node.tag_name().namespace()),
        Some("http://apple.com/ns/ical/")
    );
    // Each property only when given, and a color only when it is `#RRGGBB`.
    let renamed = proppatch(Some("Work"), None);
    assert!(renamed.contains("<d:displayname>Work</d:displayname>"));
    assert!(!renamed.contains("calendar-color"));
    let recolored = proppatch(None, Some("#db4035"));
    assert!(!recolored.contains("displayname"));
    assert!(recolored.contains("#DB4035FF"));
    assert!(!proppatch(None, Some("red")).contains("calendar-color"));
}

#[test]
fn reads_refused_properties() {
    let applied = r#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:x1="http://apple.com/ns/ical/">
  <d:response>
    <d:href>/cal/alex/p1/</d:href>
    <d:propstat>
      <d:prop><d:displayname/><x1:calendar-color/></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>"#;
    assert!(refused(applied).is_empty());
    let partial = r#"<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/cal/alex/p1/</D:href>
    <D:propstat>
      <D:prop><D:displayname/></D:prop>
      <D:status>HTTP/1.1 424 Failed Dependency</D:status>
    </D:propstat>
    <D:propstat>
      <D:prop><calendar-color xmlns="http://apple.com/ns/ical/"/></D:prop>
      <D:status>HTTP/1.1 403 Forbidden</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>"#;
    assert_eq!(refused(partial), vec!["displayname", "calendar-color"]);
    assert!(refused("not xml").is_empty());
}

#[test]
fn names_new_calendars_after_the_project() {
    assert_eq!(collection("/cal/alex/", "p1"), "/cal/alex/p1/");
    assert_eq!(
        collection("https://dav.example.com/cal/alex", "a b/c"),
        "/cal/alex/a%20b-c/"
    );
    assert_eq!(collection("/cal/", ".."), "/cal/project/");
    assert_eq!(collection("/cal/", ""), "/cal/project/");
}

#[test]
fn reads_error_conditions() {
    let refused = r#"<?xml version="1.0"?><d:error xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><c:calendar-collection-location-ok/></d:error>"#;
    assert_eq!(
        condition(refused).as_deref(),
        Some("calendar-collection-location-ok")
    );
    let sabre = r#"<?xml version="1.0" encoding="utf-8"?>
<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns">
  <s:exception>Sabre\DAV\Exception\MethodNotAllowed</s:exception>
  <s:message>The resource you tried to create already exists</s:message>
</d:error>"#;
    assert_eq!(condition(sabre).as_deref(), Some("exception"));
    assert_eq!(condition("<html/>"), None);
    assert_eq!(condition("not xml"), None);
}
