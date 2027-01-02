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

    async fn put_if_absent(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<bool> {
        let failed = internal("storage.s3.create.failed");
        let url = self.requests.put(key, &Timestamp::now());
        let response = self
            .transport
            .send_conditional(Method::PUT, &url, bytes, TIMEOUT, true)
            .await
            .map_err(failed)?;
        match response.status() {
            status if status.is_success() => Ok(true),
            StatusCode::PRECONDITION_FAILED => Ok(false),
            _ => Err(failed(failure(response).await)),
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
