//! Blob storage adapters: where the Taskies API keeps attachment files. They implement the
//! core [`BlobStore`] port; the composition root picks one.
//!
//! [`LocalBlobs`] keeps files on local disk. An S3-compatible adapter (MinIO, AWS) is the next
//! step (`docs/env.md`, "Attachments").

mod local;

pub use crate::local::LocalBlobs;
pub use taskies_core::BlobStore;
