//! CalDAV sync for Taskies, without the network (`docs/sync.md`, "CalDAV").
//!
//! Pure Rust and no IO, so the web app (through `@taskies/wasm/caldav`), the Tauri apps and
//! the server share it. The caller makes every HTTP request; this crate builds the bodies,
//! reads the answers, maps tasks to `VTODO`s and back, and plans each sync step.
//!
//! - [`ical`]: iCalendar parse and print, keeping unknown lines byte for byte.
//! - [`mapping`]: [`read`] a `VTODO` into a `Task`, [`write`] a `Task` into its `VTODO`.
//! - [`dav`]: WebDAV request bodies, the multistatus parser, href helpers.
//! - [`sync`]: [`SyncState`] per calendar and the pull and push plans.
//!
//! # Adapter API
//!
//! Discovery, once per account (the account URL may already be a principal or home set):
//!
//! 1. `PROPFIND` `Depth: 0` the account URL with [`dav::principal`]; [`Multistatus::principal`].
//! 2. `PROPFIND` `Depth: 0` the principal with [`dav::home`]; [`Multistatus::home`].
//! 3. `PROPFIND` `Depth: 1` the home set with [`dav::calendars`];
//!    [`Multistatus::calendars`] lists the task calendars. Each one maps to a project and
//!    gets a [`SyncState::new`].
//!
//! A project without a calendar gets one: `MKCALENDAR` at [`dav::collection`] in the home set
//! with [`dav::mkcalendar`]; [`dav::condition`] names why a server refused it. A renamed or
//! recolored project changes its calendar with `PROPPATCH` [`dav::proppatch`];
//! [`dav::refused`] names the properties the server did not set.
//!
//! A sync run per calendar:
//!
//! 1. `PROPFIND` `Depth: 0` the calendar with [`dav::calendars`]; skip the pull when
//!    [`SyncState::is_stale`] is false.
//! 2. With a sync token: `REPORT` [`dav::sync_collection`] and [`plan_sync`]. When the
//!    server rejects the token ([`dav::is_token_invalid`] on a 403 or 409 body), clear
//!    `syncToken` and report again without one. Without sync support: `PROPFIND` `Depth: 1`
//!    with [`dav::etags`] and [`plan_listing`].
//! 3. `REPORT` [`dav::multiget`] for `pull.fetch` (in batches), then [`merge`] with the
//!    device's tasks and the outbox ids. Store `tasks` and `labels`, delete `deleted`, clear
//!    the outbox entries in `dropped`, keep `state`. Repeat from 2 while `pull.more`.
//! 4. [`push`] the outbox changes of the calendar's project; clear `unchanged`. Send each
//!    request; on `2xx` call [`confirm`] with the `ETag` header and clear the outbox entry.
//!    On `412` (or `404` for an `If-Match` upload) `GET` the resource and call [`resolve`]:
//!    send `retry` when present, otherwise store `task` (and `labels`) when present, and
//!    clear the outbox entry.
//!
//! Every function takes and returns plain serializable values (serde camelCase, TypeScript
//! types generated with ts-rs), and the clock and time zone come in through [`Mapping`].

#![warn(clippy::string_slice, clippy::disallowed_methods)]

pub mod dav;
pub mod error;
pub mod ical;
pub mod mapping;
pub mod sync;

#[cfg(test)]
mod fixtures;
#[cfg(test)]
#[path = "../tests/support/hostile.rs"]
mod hostile;

pub use crate::dav::{Collection, DavResponse, Multistatus};
pub use crate::error::CaldavError;
pub use crate::mapping::{Mapping, Remote, read, write};
pub use crate::sync::{
    DavRequest, ItemError, Method, Outgoing, Pull, Pulled, Push, Resolved, SyncItem, SyncState,
    confirm, merge, plan_listing, plan_sync, push, resolve,
};
