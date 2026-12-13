//! WebDAV folder sync for Taskies, without the network (`docs/sync.md`, "WebDAV").
//!
//! A WebDAV account is a folder on any WebDAV server (Nextcloud Files, ownCloud, Apache
//! `mod_dav`, rclone, ...). Every record of the account is one JSON file in a folder per kind,
//! and every attachment's bytes one file in `files/`:
//!
//! ```text
//! <folder>/projects/<id>.json   <folder>/tasks/<id>.json   ...   <folder>/files/<id>
//! ```
//!
//! Pure Rust and no IO, like `taskies-caldav`, whose WebDAV bodies and multistatus parser it
//! uses. The caller makes every HTTP request; this crate names the hrefs, writes and reads the
//! record files (checking each record with the domain's rules), and plans each sync step.
//!
//! # Adapter API
//!
//! Once per account, while [`State::ready`] is false: `MKCOL` each href of [`folders`] in order
//! (`201` made, `405` already there), then set `ready`.
//!
//! A sync run:
//!
//! 1. For each [`Kind`]: `PROPFIND` `Depth: 1` its [`folder`] with `dav::etags` and [`plan`]
//!    the listing. A `404` means the folder is gone: `MKCOL` it again and plan an empty listing.
//! 2. `GET` every href in `fetch`, then [`merge`] all of them, with the outbox changes as
//!    [`Pending`]. Store `put`, delete `deleted`, clear the outbox entries in `dropped`.
//! 3. [`push`] the outbox changes; clear `unchanged`. Send each request; on `2xx` call
//!    [`confirm`] with the `ETag` header and clear the outbox entry. On `412` (or `404` for an
//!    `If-Match` request) `GET` the file and call [`resolve`]: send `retry` when present,
//!    otherwise store `put` when present, and clear the outbox entry.
//!
//! Every function takes and returns plain serializable values (serde camelCase, TypeScript
//! types generated with ts-rs).

pub mod error;
pub mod layout;
pub mod record;
pub mod sync;

pub use crate::error::WebdavError;
pub use crate::layout::{blob, file, folder, folders, root};
pub use crate::record::{Record, decode, encode};
pub use crate::sync::{
    Fetched, Key, Method, Outgoing, Pending, Pull, Pulled, Push, Request, Resolved, State,
    StateItem, confirm, merge, plan, push, resolve,
};
pub use taskies_domain::sync::Kind;
