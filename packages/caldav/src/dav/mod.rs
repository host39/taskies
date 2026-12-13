//! WebDAV and CalDAV request bodies (RFC 4918, 4791, 6578) and their multistatus answers.
//!
//! The caller sends each body with the method and `Depth` its function names, as
//! `Content-Type: application/xml; charset=utf-8`, and gives the `207 Multi-Status` body to
//! `parse`.

mod body;
mod href;
mod multistatus;

#[cfg(test)]
mod tests;

pub use crate::dav::body::{
    calendars, etags, home, mkcalendar, multiget, principal, proppatch, sync_collection,
};
pub use crate::dav::href::{canonical, collection, join, resource};
pub use crate::dav::multistatus::{
    Collection, DavResponse, Multistatus, condition, is_token_invalid, parse, refused,
};

pub(crate) const DAV: &str = "DAV:";
pub(crate) const CALDAV: &str = "urn:ietf:params:xml:ns:caldav";
pub(crate) const SERVER: &str = "http://calendarserver.org/ns/";
pub(crate) const APPLE: &str = "http://apple.com/ns/ical/";
