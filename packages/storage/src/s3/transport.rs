//! Sends signed S3 requests with hyper and rustls (aws-lc-rs with the hybrid post-quantum key
//! exchange X25519MLKEM768 first, Mozilla's root certificates).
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
pub(super) const TIMEOUT: Duration = Duration::from_secs(30);

pub(super) struct Transport {
    client: Client<HttpsConnector<HttpConnector>, Full<Bytes>>,
}

impl Transport {
    pub(super) fn new() -> Result<Self, BoxError> {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        Ok(Self::with_tls(config(roots)?))
    }

    fn with_tls(tls: ClientConfig) -> Self {
        let mut http = HttpConnector::new();
        http.enforce_http(false);
        http.set_connect_timeout(Some(CONNECT_TIMEOUT));
        let https = HttpsConnectorBuilder::new()
            .with_tls_config(tls)
            .https_or_http()
            .enable_http1()
            .wrap_connector(http);
        Self {
            client: Client::builder(TokioExecutor::new()).build(https),
        }
    }

    /// Sends the request and waits at most `timeout` for the response head (the body, if any,
    /// is sent within that time too).
    pub(super) async fn send(
        &self,
        method: Method,
        url: &Url,
        body: Bytes,
        timeout: Duration,
    ) -> Result<Response<Incoming>, BoxError> {
        self.send_conditional(method, url, body, timeout, false)
            .await
    }

    pub(super) async fn send_conditional(
        &self,
        method: Method,
        url: &Url,
        body: Bytes,
        timeout: Duration,
        only_if_absent: bool,
    ) -> Result<Response<Incoming>, BoxError> {
        let uri: Uri = url
            .as_str()
            .parse()
            .map_err(|_| "the signed S3 URL is not a valid URI")?;
        let mut request = Request::builder().method(method).uri(uri);
        if only_if_absent {
            request = request.header(hyper::header::IF_NONE_MATCH, "*");
        }
        let request = request.body(Full::new(body))?;
        match tokio::time::timeout(timeout, self.client.request(request)).await {
            Ok(result) => Ok(result?),
            Err(_) => Err(format!("S3 did not answer within {} seconds", timeout.as_secs()).into()),
        }
    }
}

/// A client configuration on aws-lc-rs that trusts `roots`. With rustls's `prefer-post-quantum`
/// feature the provider lists the hybrid post-quantum group `X25519MLKEM768` first, so the client
/// sends its key share in the first hello and falls back to `X25519` for servers without it. The
/// provider is passed in, so the ring provider that other crates link never takes over.
fn config(roots: RootCertStore) -> Result<ClientConfig, BoxError> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

/// The whole body of a response, at most `limit` bytes, within [`TIMEOUT`].
pub(super) async fn read(response: Response<Incoming>, limit: usize) -> Result<Bytes, BoxError> {
    let body = Limited::new(response.into_body(), limit).collect();
    match tokio::time::timeout(TIMEOUT, body).await {
        Ok(collected) => Ok(collected?.to_bytes()),
        Err(_) => Err("the S3 response body timed out".into()),
    }
}

#[cfg(test)]
mod tests {
    use rcgen::{CertifiedKey, generate_simple_self_signed};
    use rustls::crypto::aws_lc_rs::{self, kx_group};
    use rustls::crypto::{CryptoProvider, SupportedKxGroup};
    use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
    use rustls::version::TLS13;
    use rustls::{NamedGroup, ServerConfig};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::task::JoinHandle;
    use tokio_rustls::TlsAcceptor;

    use super::*;

    /// A one-request HTTPS server on the loopback host with a fresh self-signed certificate,
    /// TLS 1.3 only, that offers just the key exchange `groups` and answers `body`. Returns the
    /// roots that trust it, its port, and the task that yields the group it negotiated.
    async fn serve(
        groups: Vec<&'static dyn SupportedKxGroup>,
        body: &'static str,
    ) -> (RootCertStore, u16, JoinHandle<Option<NamedGroup>>) {
        let CertifiedKey { cert, signing_key } =
            generate_simple_self_signed(vec!["127.0.0.1".to_owned()]).expect("certificate");
        let mut roots = RootCertStore::empty();
        roots.add(cert.der().clone()).expect("root");
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(signing_key.serialize_der()));
        let provider = CryptoProvider {
            kx_groups: groups,
            ..aws_lc_rs::default_provider()
        };
        let config = ServerConfig::builder_with_provider(Arc::new(provider))
            .with_protocol_versions(&[&TLS13])
            .expect("versions")
            .with_no_client_auth()
            .with_single_cert(vec![cert.der().clone()], key)
            .expect("server configuration");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let port = listener.local_addr().expect("address").port();
        let acceptor = TlsAcceptor::from(Arc::new(config));
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("connection");
            let mut stream = acceptor.accept(socket).await.expect("handshake");
            let group = stream
                .get_ref()
                .1
                .negotiated_key_exchange_group()
                .map(SupportedKxGroup::name);
            let mut request = Vec::new();
            let mut buffer = [0; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = stream.read(&mut buffer).await.expect("request");
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
            }
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            stream
                .write_all(format!("{head}{body}").as_bytes())
                .await
                .expect("response");
            stream.shutdown().await.ok();
            group
        });
        (roots, port, server)
    }

    /// Servers that offer only the hybrid group, and servers that list classical groups first:
    /// rustls servers pick the first group in the client's order that they support, so the
    /// second case checks that the client prefers `X25519MLKEM768`, not only that it offers it.
    fn servers() -> [Vec<&'static dyn SupportedKxGroup>; 2] {
        [
            vec![kx_group::X25519MLKEM768],
            vec![
                kx_group::X25519,
                kx_group::SECP256R1,
                kx_group::X25519MLKEM768,
            ],
        ]
    }

    #[test]
    fn prefers_hybrid_post_quantum_key_exchange() {
        let tls = config(RootCertStore::empty()).expect("configuration");
        let groups: Vec<NamedGroup> = tls
            .crypto_provider()
            .kx_groups
            .iter()
            .map(|group| group.name())
            .collect();
        assert_eq!(groups.first(), Some(&NamedGroup::X25519MLKEM768));
        assert!(groups.contains(&NamedGroup::X25519), "classical fallback");
    }

    #[tokio::test]
    async fn sends_over_hybrid_post_quantum_tls() {
        for groups in servers() {
            let (roots, port, server) = serve(groups, "<ok/>").await;
            let transport = Transport::with_tls(config(roots).expect("configuration"));
            let url = Url::parse(&format!("https://127.0.0.1:{port}/bucket/key")).expect("url");
            let response = transport
                .send(Method::GET, &url, Bytes::new(), TIMEOUT)
                .await
                .expect("sent");
            assert_eq!(response.status(), 200);
            assert_eq!(read(response, 1024).await.expect("body"), "<ok/>");
            let group = server.await.expect("server");
            assert_eq!(group, Some(NamedGroup::X25519MLKEM768));
        }
    }
}
