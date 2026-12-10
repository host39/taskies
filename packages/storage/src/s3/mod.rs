//! Attachment files in an S3-compatible bucket: `<user id>/<key name>` per file.
//!
//! [`requests`] signs every request (SigV4 presigned URLs, through `rusty-s3`) and reads the
//! listings, without IO; [`transport`] sends them with hyper and rustls on aws-lc-rs
//! (hybrid post-quantum key exchange first).

mod blobs;
mod config;
mod requests;
mod transport;

pub use crate::s3::blobs::S3Blobs;
pub use crate::s3::config::S3Config;
