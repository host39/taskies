use roxmltree::{Document, Node};
use serde::{Deserialize, Serialize};

use crate::dav::{APPLE, CALDAV, DAV, SERVER};
use crate::error::CaldavError;

/// A `207 Multi-Status` body.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Multistatus {
    pub responses: Vec<DavResponse>,
    /// The new token of a `sync-collection` report.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_token: Option<String>,
}

/// One `response` of a multistatus: a resource and the properties the server returned with
/// `200 OK`. Properties the request did not ask for, or that failed, are absent.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DavResponse {
    /// As the server wrote it; compare hrefs with `canonical`.
    pub href: String,
    /// The status of the whole response, when the server gave one instead of property
    /// statuses (`404` for a resource removed since the last `sync-collection`).
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    /// `getetag`, with its quotes, ready for `If-Match`.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    /// `calendar-data`: the iCalendar text.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `calendar-color` as `#RRGGBB` (Apple's alpha dropped).
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ctag: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_token: Option<String>,
    /// `current-user-principal`.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal: Option<String>,
    /// `calendar-home-set`.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home: Option<String>,
    /// `resourcetype` has `collection`.
    #[serde(default)]
    pub collection: bool,
    /// `resourcetype` has `calendar`.
    #[serde(default)]
    pub calendar: bool,
    /// `supported-calendar-component-set`, upper case (`VTODO`, `VEVENT`).
    #[serde(default)]
    pub components: Vec<String>,
    /// `current-user-privilege-set` was returned without `write`, `write-content` or `all`.
    #[serde(default)]
    pub read_only: bool,
}

/// A task calendar of the user, from `Multistatus::calendars`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Collection {
    pub href: String,
    /// `displayname`, or the last path segment without one.
    pub name: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ctag: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_token: Option<String>,
    #[serde(default)]
    pub read_only: bool,
}

impl Multistatus {
    /// The first `current-user-principal` href.
    pub fn principal(&self) -> Option<String> {
        self.responses
            .iter()
            .find_map(|response| response.principal.clone())
    }

    /// The first `calendar-home-set` href.
    pub fn home(&self) -> Option<String> {
        self.responses
            .iter()
            .find_map(|response| response.home.clone())
    }

    /// The calendars that hold tasks: `resourcetype` `calendar` whose component set has
    /// `VTODO`, or has no set (RFC 4791: then every type is allowed).
    pub fn calendars(&self) -> Vec<Collection> {
        self.responses
            .iter()
            .filter(|response| response.calendar)
            .filter(|response| {
                response.components.is_empty()
                    || response.components.iter().any(|kind| kind == "VTODO")
            })
            .map(|response| Collection {
                href: response.href.clone(),
                name: response
                    .name
                    .clone()
                    .filter(|name| !name.trim().is_empty())
                    .unwrap_or_else(|| last_segment(&response.href)),
                color: response.color.clone(),
                ctag: response.ctag.clone(),
                sync_token: response.sync_token.clone(),
                read_only: response.read_only,
            })
            .collect()
    }
}

/// Reads a multistatus body. Elements are matched by namespace and local name, so any
/// prefixes work.
pub fn parse(xml: &str) -> Result<Multistatus, CaldavError> {
    let document = Document::parse(xml).map_err(|error| CaldavError::xml(error.to_string()))?;
    let root = document.root_element();
    if !is(root, DAV, "multistatus") {
        return Err(CaldavError::xml("expected a DAV multistatus"));
    }
    let mut multistatus = Multistatus::default();
    for child in root.children().filter(Node::is_element) {
        if is(child, DAV, "sync-token") {
            multistatus.sync_token = text(child);
        } else if is(child, DAV, "response") {
            multistatus.responses.extend(response(child));
        }
    }
    Ok(multistatus)
}

/// True when an error body (`403` or `409` to `sync-collection`) says the sync token is no
/// longer valid; the caller then syncs from scratch without a token.
pub fn is_token_invalid(body: &str) -> bool {
    match Document::parse(body) {
        Ok(document) => document
            .descendants()
            .any(|node| is(node, DAV, "valid-sync-token")),
        Err(_) => body.contains("valid-sync-token"),
    }
}

/// The condition an error body names (RFC 4918 `DAV:error`), such as
/// `calendar-collection-location-ok` or `resource-must-be-null` for a refused `MKCALENDAR`:
/// the local name of the first element inside `error`.
pub fn condition(body: &str) -> Option<String> {
    let document = Document::parse(body).ok()?;
    let root = document.root_element();
    if !is(root, DAV, "error") {
        return None;
    }
    root.children()
        .find(Node::is_element)
        .map(|node| node.tag_name().name().to_owned())
}

/// The properties a `PROPPATCH` answer (`207 Multi-Status`) did not set, by local name
/// (`displayname`, `calendar-color`): those in a `propstat` whose status is not 2xx, such as
/// `403` for a protected property or `424` when the server applies all or nothing. Empty when
/// every property was set; a body that is not XML names none.
pub fn refused(body: &str) -> Vec<String> {
    let Ok(document) = Document::parse(body) else {
        return Vec::new();
    };
    document
        .descendants()
        .filter(|node| is(*node, DAV, "propstat"))
        .filter(|propstat| {
            propstat
                .children()
                .find(|part| is(*part, DAV, "status"))
                .and_then(text)
                .and_then(|line| status(&line))
                .is_some_and(|code| !(200..300).contains(&code))
        })
        .flat_map(|propstat| {
            propstat
                .children()
                .filter(|part| is(*part, DAV, "prop"))
                .flat_map(|prop| prop.children().filter(Node::is_element))
                .map(|property| property.tag_name().name().to_owned())
                .collect::<Vec<_>>()
        })
        .collect()
}

fn response(node: Node) -> Vec<DavResponse> {
    let mut base = DavResponse::default();
    let hrefs: Vec<String> = node
        .children()
        .filter(|child| is(*child, DAV, "href"))
        .filter_map(text)
        .collect();
    for child in node.children().filter(Node::is_element) {
        if is(child, DAV, "status") {
            base.status = text(child).and_then(|line| status(&line));
        } else if is(child, DAV, "propstat") {
            let ok = child
                .children()
                .find(|part| is(*part, DAV, "status"))
                .and_then(text)
                .and_then(|line| status(&line))
                .is_none_or(|code| (200..300).contains(&code));
            if !ok {
                continue;
            }
            for prop in child.children().filter(|part| is(*part, DAV, "prop")) {
                for property in prop.children().filter(Node::is_element) {
                    read_property(property, &mut base);
                }
            }
        }
    }
    hrefs
        .into_iter()
        .map(|href| DavResponse {
            href,
            ..base.clone()
        })
        .collect()
}

fn read_property(node: Node, out: &mut DavResponse) {
    if is(node, DAV, "getetag") {
        out.etag = text(node);
    } else if is(node, CALDAV, "calendar-data") {
        out.data = all_text(node);
    } else if is(node, DAV, "displayname") {
        out.name = text(node);
    } else if is(node, APPLE, "calendar-color") {
        out.color = text(node).and_then(|color| color_rgb(&color));
    } else if is(node, SERVER, "getctag") {
        out.ctag = text(node);
    } else if is(node, DAV, "sync-token") {
        out.sync_token = text(node);
    } else if is(node, DAV, "current-user-principal") {
        out.principal = href(node);
    } else if is(node, CALDAV, "calendar-home-set") {
        out.home = href(node);
    } else if is(node, DAV, "resourcetype") {
        out.collection = node.children().any(|kind| is(kind, DAV, "collection"));
        out.calendar = node.children().any(|kind| is(kind, CALDAV, "calendar"));
    } else if is(node, CALDAV, "supported-calendar-component-set") {
        out.components = node
            .children()
            .filter(|comp| is(*comp, CALDAV, "comp"))
            .filter_map(|comp| comp.attribute("name"))
            .map(str::to_ascii_uppercase)
            .collect();
    } else if is(node, DAV, "current-user-privilege-set") {
        out.read_only = !node.descendants().any(|privilege| {
            is(privilege, DAV, "write")
                || is(privilege, DAV, "write-content")
                || is(privilege, DAV, "all")
        });
    }
}

fn is(node: Node, namespace: &str, name: &str) -> bool {
    node.is_element()
        && node.tag_name().name() == name
        && node.tag_name().namespace() == Some(namespace)
}

/// The trimmed text of an element, none when empty.
fn text(node: Node) -> Option<String> {
    all_text(node)
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
}

/// Every text and CDATA piece inside an element, joined, untrimmed.
fn all_text(node: Node) -> Option<String> {
    let joined: String = node
        .descendants()
        .filter(Node::is_text)
        .filter_map(|child| child.text())
        .collect();
    (!joined.trim().is_empty()).then_some(joined)
}

fn href(node: Node) -> Option<String> {
    node.children()
        .find(|child| is(*child, DAV, "href"))
        .and_then(text)
}

/// `HTTP/1.1 404 Not Found` gives 404.
fn status(line: &str) -> Option<u16> {
    line.split_whitespace().nth(1)?.parse().ok()
}

fn color_rgb(color: &str) -> Option<String> {
    let color = color.trim();
    let hex = color.strip_prefix('#')?;
    if !matches!(hex.len(), 6 | 8) || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    color.get(..7).map(str::to_owned)
}

fn last_segment(href: &str) -> String {
    href.trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_owned()
}
