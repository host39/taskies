//! [`BlobStore`] on an S3-compatible bucket.
//!
//! Each file is one object, `<user id>/<key name>`; a `PUT` replaces an object whole, so a
//! reader sees the old file or the new one. Requests are signed with the bucket's access key
//! (SigV4 presigned URLs) and sent over hyper; every request has a time limit, and a download
//! fails when no bytes arrive for [`IDLE_TIMEOUT`].

use std::time::Duration;
use std::{fmt, io};

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::stream;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::header::CONTENT_LENGTH;
use hyper::{Method, Response, StatusCode};
use jiff::Timestamp;
use taskies_core::{Blob, BlobKey, BlobStore, BoxError, DomainError, DomainResult, Stored};
use uuid::Uuid;

use crate::s3::config::S3Config;
use crate::s3::requests::{self, Page, Requests};
use crate::s3::transport::{self, TIMEOUT, Transport};

/// Longest wait for an upload (files are up to 25 MiB).
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Longest pause between two chunks of a download.
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// Largest listing page read (1,000 keys take about 350 KiB).
const LISTING_LIMIT: usize = 4 * 1024 * 1024;
/// Largest error body read.
const ERROR_LIMIT: usize = 16 * 1024;

pub struct S3Blobs {
    requests: Requests,
    transport: Transport,
}

impl fmt::Debug for S3Blobs {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("S3Blobs").finish_non_exhaustive()
    }
}

impl S3Blobs {
    /// Checks the endpoint and bucket name and builds the client; no request is sent yet.
    pub fn new(config: &S3Config) -> Result<Self, BoxError> {
        let requests =
            Requests::new(config).map_err(|name| format!("storage.s3.config.invalid {name}"))?;
        Ok(Self {
            requests,
            transport: Transport::new()?,
        })
    }

    async fn send(
        &self,
        method: Method,
        url: &url::Url,
        body: Bytes,
        timeout: Duration,
    ) -> Result<Response<Incoming>, BoxError> {
        self.transport.send(method, url, body, timeout).await
    }

    async fn page<T>(
        &self,
        url: url::Url,
        parse: impl Fn(&str) -> Result<Page<T>, String>,
    ) -> Result<Page<T>, BoxError> {
        let response = self.send(Method::GET, &url, Bytes::new(), TIMEOUT).await?;
        if response.status() != StatusCode::OK {
            return Err(failure(response).await);
        }
        let body = transport::read(response, LISTING_LIMIT).await?;
        Ok(parse(&String::from_utf8_lossy(&body))?)
    }
}

/// An error naming the status and S3's error code, never the URL.
async fn failure(response: Response<Incoming>) -> BoxError {
    let status = response.status();
    let body = transport::read(response, ERROR_LIMIT)
        .await
        .unwrap_or_default();
    match requests::error_code(&String::from_utf8_lossy(&body)) {
        Some(code) => format!("S3 answered {status} ({code})").into(),
        None => format!("S3 answered {status}").into(),
    }
}

fn internal(key: &'static str) -> impl Fn(BoxError) -> DomainError + Copy {
    move |error| DomainError::internal(key, error)
}

/// The body as chunks; a chunk that takes longer than [`IDLE_TIMEOUT`] ends it with an error.
fn chunks(body: Incoming) -> taskies_core::BlobStream {
    Box::pin(stream::unfold(Some(body), |body| async move {
        let mut body = body?;
        loop {
            match tokio::time::timeout(IDLE_TIMEOUT, body.frame()).await {
                Err(_) => {
                    let error = io::Error::new(io::ErrorKind::TimedOut, "S3 download stalled");
                    return Some((Err(error), None));
                }
                Ok(None) => return None,
                Ok(Some(Err(error))) => return Some((Err(io::Error::other(error)), None)),
                Ok(Some(Ok(frame))) => {
                    if let Ok(data) = frame.into_data()
                        && !data.is_empty()
                    {
                        return Some((Ok(data), Some(body)));
                    }
                }
            }
        }
    }))
}

#[async_trait]
impl BlobStore for S3Blobs {
    async fn put(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<()> {
        let failed = internal("storage.s3.put.failed");
        let url = self.requests.put(key, &Timestamp::now());
        let response = self
            .send(Method::PUT, &url, bytes, UPLOAD_TIMEOUT)
            .await
            .map_err(failed)?;
        if response.status().is_success() {
            Ok(())
        } else {
            Err(failed(failure(response).await))
        }
    }

    async fn get(&self, key: &BlobKey) -> DomainResult<Option<Blob>> {
        let failed = internal("storage.s3.get.failed");
        let url = self.requests.get(key, &Timestamp::now());
        let response = self
            .send(Method::GET, &url, Bytes::new(), TIMEOUT)
            .await
            .map_err(failed)?;
        match response.status() {
            StatusCode::OK => {}
            StatusCode::NOT_FOUND => return Ok(None),
            _ => return Err(failed(failure(response).await)),
        }
        let size = response
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .ok_or_else(|| failed("S3 sent no Content-Length".into()))?;
        Ok(Some(Blob {
            size,
            body: chunks(response.into_body()),
        }))
    }

    async fn delete(&self, key: &BlobKey) -> DomainResult<bool> {
        let failed = internal("storage.s3.delete.failed");
        let now = Timestamp::now();
        let head = self
            .send(
                Method::HEAD,
                &self.requests.head(key, &now),
                Bytes::new(),
                TIMEOUT,
            )
            .await
            .map_err(failed)?;
        match head.status() {
            StatusCode::OK => {}
            StatusCode::NOT_FOUND => return Ok(false),
            status => return Err(failed(format!("S3 answered {status}").into())),
        }
        let response = self
            .send(
                Method::DELETE,
                &self.requests.delete(key, &now),
                Bytes::new(),
                TIMEOUT,
            )
            .await
            .map_err(failed)?;
        if response.status().is_success() {
            Ok(true)
        } else {
            Err(failed(failure(response).await))
        }
    }

    async fn list(&self, user: Uuid) -> DomainResult<Vec<Stored>> {
        let mut stored = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let url = self
                .requests
                .list(user, token.as_deref(), &Timestamp::now());
            let page = self
                .page(url, |xml| requests::files(user, xml))
                .await
                .map_err(internal("storage.s3.list.failed"))?;
            stored.extend(page.items);
            match page.next {
                Some(next) => token = Some(next),
                None => return Ok(stored),
            }
        }
    }

    async fn users(&self) -> DomainResult<Vec<Uuid>> {
        let mut users = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let url = self.requests.users(token.as_deref(), &Timestamp::now());
            let page = self
                .page(url, requests::users)
                .await
                .map_err(internal("storage.s3.users.failed"))?;
            users.extend(page.items);
            match page.next {
                Some(next) => token = Some(next),
                None => return Ok(users),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use futures_util::StreamExt;

    use super::*;

    fn env(name: &str, default: &str) -> String {
        std::env::var(name)
            .ok()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| default.to_owned())
    }

    /// Runs against an S3-compatible server when one answers: a local MinIO at
    /// `http://localhost:9000` with its default credentials, or the server the `S3_TEST_*`
    /// variables name (`ENDPOINT`, `REGION`, `BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`,
    /// `PATH_STYLE`). Passes without checking anything when none is reachable. The bucket is
    /// created when missing; the test deletes what it writes.
    #[tokio::test]
    #[ignore = "needs an S3-compatible server (MinIO); passes when none is reachable"]
    async fn round_trip_on_s3() {
        let config = S3Config {
            endpoint: env("S3_TEST_ENDPOINT", "http://localhost:9000"),
            region: env("S3_TEST_REGION", "us-east-1"),
            bucket: env("S3_TEST_BUCKET", "taskies-test"),
            access_key_id: env("S3_TEST_ACCESS_KEY_ID", "minioadmin"),
            secret_access_key: env("S3_TEST_SECRET_ACCESS_KEY", "minioadmin"),
            path_style: env("S3_TEST_PATH_STYLE", "true") == "true",
        };
        let endpoint = url::Url::parse(&config.endpoint).expect("endpoint");
        let address = (
            endpoint.host_str().expect("host").to_owned(),
            endpoint.port_or_known_default().expect("port"),
        );
        let reachable = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::net::TcpStream::connect(address),
        )
        .await;
        if !matches!(reachable, Ok(Ok(_))) {
            return;
        }

        let blobs = S3Blobs::new(&config).expect("client");
        let created = blobs
            .send(
                Method::PUT,
                &blobs.requests.create_bucket(&Timestamp::now()),
                Bytes::new(),
                TIMEOUT,
            )
            .await
            .expect("create bucket");
        assert!(
            created.status().is_success() || created.status() == StatusCode::CONFLICT,
            "create bucket: {}",
            created.status()
        );

        let user = Uuid::new_v4();
        let key = BlobKey::new(user, "a1");
        assert!(blobs.get(&key).await.expect("get").is_none());
        assert!(!blobs.delete(&key).await.expect("delete"));

        let large: Vec<u8> = (0..300_000_u32).map(|index| (index % 251) as u8).collect();
        blobs
            .put(&key, Bytes::from(large.clone()))
            .await
            .expect("put");
        let blob = blobs.get(&key).await.expect("get").expect("found");
        assert_eq!(blob.size, large.len() as u64);
        let mut read = Vec::new();
        let mut body = blob.body;
        while let Some(chunk) = body.next().await {
            read.extend_from_slice(&chunk.expect("chunk"));
        }
        assert_eq!(read, large);

        blobs
            .put(&key, Bytes::from_static(b"new"))
            .await
            .expect("replace");
        let other = BlobKey::new(user, "a2");
        blobs
            .put(&other, Bytes::from_static(b"x"))
            .await
            .expect("put");
        let mut listed = blobs.list(user).await.expect("list");
        listed.sort_by(|left, right| left.key.name().cmp(right.key.name()));
        let mut expected = vec![(key.clone(), 3), (other.clone(), 1)];
        expected.sort_by(|left, right| left.0.name().cmp(right.0.name()));
        assert_eq!(
            listed
                .iter()
                .map(|stored| (stored.key.clone(), stored.size))
                .collect::<Vec<_>>(),
            expected
        );
        assert!(listed.iter().all(|stored| stored.modified > 0));
        assert!(blobs.users().await.expect("users").contains(&user));
        assert!(blobs.list(Uuid::new_v4()).await.expect("list").is_empty());

        assert!(blobs.delete(&key).await.expect("delete"));
        assert!(blobs.delete(&other).await.expect("delete"));
        assert!(blobs.get(&key).await.expect("get").is_none());
        assert!(!blobs.users().await.expect("users").contains(&user));

        let mut wrong = config.clone();
        wrong.secret_access_key = "wrong-secret".to_owned();
        let error = S3Blobs::new(&wrong)
            .expect("client")
            .put(&key, Bytes::from_static(b"x"))
            .await
            .expect_err("refused")
            .to_string();
        assert!(!error.contains("X-Amz-Signature"), "{error}");
        assert!(!error.contains(&config.access_key_id), "{error}");
    }
}
