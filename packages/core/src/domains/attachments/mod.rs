//! Attachments: the files of attachment records, their storage port, and the rules for
//! uploading, serving and cleaning them up (`docs/sync.md`, "Attachments").

pub mod blobs;
pub(crate) mod cleanup;
pub mod service;

pub use crate::domains::attachments::blobs::{
    Blob, BlobKey, BlobStore, BlobStream, StagedBlob, Stored, hex,
};
pub use crate::domains::attachments::service::{
    AttachmentService, CHECKSUM_MISMATCH, FileInfo, QUOTA_EXCEEDED, TOO_LARGE, Upload, Uploaded,
    max_upload,
};

#[cfg(test)]
mod tests;
