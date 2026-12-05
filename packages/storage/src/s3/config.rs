//! Settings of the S3 adapter (`docs/env.md`, "Attachments").

use std::fmt;

/// Where the bucket is and how to sign in to it. `Debug` leaves the secret out.
#[derive(Clone, Eq, PartialEq)]
pub struct S3Config {
    /// `https://` (or `http://` for a local MinIO) base URL of the service.
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    /// `https://host/bucket/key` instead of `https://bucket.host/key` (MinIO and most
    /// self-hosted servers need it).
    pub path_style: bool,
}

impl S3Config {
    /// The AWS endpoint of `region`, used when `S3_ENDPOINT` is not set.
    pub fn aws(region: &str) -> String {
        format!("https://s3.{region}.amazonaws.com")
    }
}

impl fmt::Debug for S3Config {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("S3Config")
            .field("endpoint", &self.endpoint)
            .field("region", &self.region)
            .field("bucket", &self.bucket)
            .field("access_key_id", &self.access_key_id)
            .field("path_style", &self.path_style)
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_leaves_the_secret_out() {
        let config = S3Config {
            endpoint: S3Config::aws("eu-west-1"),
            region: "eu-west-1".to_owned(),
            bucket: "attachments".to_owned(),
            access_key_id: "AKIDEXAMPLE".to_owned(),
            secret_access_key: "very-secret-value".to_owned(),
            path_style: false,
        };
        let shown = format!("{config:?}");
        assert!(shown.contains("https://s3.eu-west-1.amazonaws.com"));
        assert!(shown.contains("AKIDEXAMPLE"));
        assert!(!shown.contains("very-secret-value"));
    }
}
