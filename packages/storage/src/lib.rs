//! Blob storage adapters: where the Taskies API keeps attachment files. They implement the
//! core [`BlobStore`] port; the composition root picks one.
//!
//! [`LocalBlobs`] keeps files on local disk. [`S3Blobs`] (cargo feature `s3`) keeps them in an
//! S3-compatible bucket (AWS S3, MinIO, and others; `docs/env.md`, "Attachments").

mod installation;
mod local;
#[cfg(feature = "s3")]
mod s3;

pub use crate::installation::verify_installation;
pub use crate::local::LocalBlobs;
#[cfg(feature = "s3")]
pub use crate::s3::{S3Blobs, S3Config};
pub use taskies_core::BlobStore;
