//! Sends signed S3 requests with hyper and rustls (ring, Mozilla's root certificates).
//!
//! Errors never carry the URL, which holds the signature and the access key id.

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::{Method, Request, Response, Uri};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use rustls::{ClientConfig, RootCertStore};
use taskies_core::BoxError;
use url::Url;

/// Longest wait for a connection.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Longest wait for the answer to a request without a large body, and for a whole listing or
/// error body.
pub const TIMEOUT: Duration = Duration::from_secs(30);

pub struct Transport {
    client: Client<HttpsConnector<HttpConnector>, Full<Bytes>>,
}

impl Transport {
    pub fn new() -> Result<Self, BoxError> {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let tls = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth();
        let mut http = HttpConnector::new();
        http.enforce_http(false);
        http.set_connect_timeout(Some(CONNECT_TIMEOUT));
        let https = HttpsConnectorBuilder::new()
            .with_tls_config(tls)
            .https_or_http()
            .enable_http1()
            .wrap_connector(http);
        Ok(Self {
            client: Client::builder(TokioExecutor::new()).build(https),
        })
    }

    /// Sends the request and waits at most `timeout` for the response head (the body, if any,
    /// is sent within that time too).
    pub async fn send(
        &self,
        method: Method,
        url: &Url,
        body: Bytes,
        timeout: Duration,
    ) -> Result<Response<Incoming>, BoxError> {
        let uri: Uri = url
            .as_str()
            .parse()
            .map_err(|_| "the signed S3 URL is not a valid URI")?;
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .body(Full::new(body))?;
        match tokio::time::timeout(timeout, self.client.request(request)).await {
            Ok(result) => Ok(result?),
            Err(_) => Err(format!("S3 did not answer within {} seconds", timeout.as_secs()).into()),
        }
    }
}

/// The whole body of a response, at most `limit` bytes, within [`TIMEOUT`].
pub async fn read(response: Response<Incoming>, limit: usize) -> Result<Bytes, BoxError> {
    let body = Limited::new(response.into_body(), limit).collect();
    match tokio::time::timeout(TIMEOUT, body).await {
        Ok(collected) => Ok(collected?.to_bytes()),
        Err(_) => Err("the S3 response body timed out".into()),
    }
}
