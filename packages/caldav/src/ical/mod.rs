//! A small iCalendar (RFC 5545) reader and writer, enough for `VCALENDAR` with `VTODO`.
//!
//! Content lines are unfolded on read and folded at 75 octets on write, on UTF-8 character
//! boundaries. Each property keeps the exact lines it was read from, and the printer writes
//! those lines again while the property is unchanged, so a resource that Taskies reads and
//! writes back keeps every byte of what it does not change (line endings become CRLF).

mod component;
mod line;
mod text;
mod time;

#[cfg(test)]
mod tests;

pub(crate) use crate::ical::component::edit_children;
pub use crate::ical::component::{Component, parse, print};
pub use crate::ical::line::{Param, Property};
pub use crate::ical::text::{escape, split_list, unescape};
pub use crate::ical::time::{When, format_utc, millis, vtimezone, zone};
