//! Business domains (bounded contexts).
//!
//! One module per domain, following the layout in `README.md` next to this file. Re-export each
//! domain's public API from `lib.rs`.

pub mod attachments;
pub mod backups;
pub mod sharing;
pub mod sync;
