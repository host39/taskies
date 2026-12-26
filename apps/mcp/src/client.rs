//! The Taskies server, over HTTPS with hyper and rustls (aws-lc-rs with the hybrid post-quantum
//! key exchange X25519MLKEM768 first, Mozilla's root certificates).
//!
//! It talks only to the server the person signed in to, and on the HTTP transport's sign-in page
//! to the OpenID Connect provider that server names. Plain HTTP is allowed for `localhost`
//! and loopback addresses only, so a token never crosses a network in the clear, unless the
//! operator of the HTTP transport allows it for a private network (`Server::internal`). Errors never
//! carry the token.

use std::fmt;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::header::{AUTHORIZATION, CONTENT_TYPE, HeaderValue, USER_AGENT};
use hyper::{Method, Request, Uri};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use rustls::{ClientConfig, RootCertStore};
use serde_json::Value;
use taskies_client::{Answer, Api, BridgeError, BridgeResult};
use tokio::sync::Semaphore;
use url::{Host, Url};

/// The user agent of `taskies-mcp`, as the account's session list shows it after `login`.
pub const AGENT: &str = concat!("taskies-mcp/", env!("CARGO_PKG_VERSION"));

/// Longest wait for a connection.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Longest wait for a whole answer (a sync page holds up to 1,000 records).
const TIMEOUT: Duration = Duration::from_secs(120);
/// The largest answer read: a sync page of 1,000 records of at most 256 KiB each.
const LIMIT: usize = 300 * 1024 * 1024;
/// The largest answer read from a sign-in provider.
const PROVIDER_LIMIT: usize = 1024 * 1024;
/// Longest wait for a sign-in provider's answer.
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone)]
pub struct Server {
    visitor: Option<IpAddr>,
    remaining: Option<Arc<Semaphore>>,
    base: Url,
    /// The origin people open Taskies at, which a sign-in is made for.
    app: String,
    client: Client<HttpsConnector<HttpConnector>, Full<Bytes>>,
}

impl fmt::Debug for Server {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Server").finish_non_exhaustive()
    }
}

impl Server {
    /// A client for the server at `base` (`https://tasks.example.com`).
    pub fn new(base: &str) -> BridgeResult<Self> {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        Ok(Self::with_tls(parse(base)?, config(roots)?))
    }

    /// A client for an API on a private network that the operator set up (`taskies-mcp http
    /// --allow-http`): plain `http://` to any host is allowed too.
    pub fn internal(base: &str) -> BridgeResult<Self> {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        Ok(Self::with_tls(read(base, true)?, config(roots)?))
    }

    fn with_tls(base: Url, tls: ClientConfig) -> Self {
        let mut http = HttpConnector::new();
        http.enforce_http(false);
        http.set_connect_timeout(Some(CONNECT_TIMEOUT));
        let https = HttpsConnectorBuilder::new()
            .with_tls_config(tls)
            .https_or_http()
            .enable_http1()
            .wrap_connector(http);
        Self {
            visitor: None,
            remaining: None,
            app: base.origin().ascii_serialization(),
            base,
            client: Client::builder(TokioExecutor::new()).build(https),
        }
    }

    /// For an API reached at another address than the one people open Taskies at (`url`, the
    /// server's `AUTH_PUBLIC_URL`).
    pub fn opened_at(mut self, url: &str) -> BridgeResult<Self> {
        self.app = parse(url)?.origin().ascii_serialization();
        Ok(self)
    }

    /// Only Taskies receives the resolved visitor address. Provider requests use fetch().
    pub(crate) fn for_visitor(&self, visitor: Option<IpAddr>) -> Self {
        Self {
            visitor,
            ..self.clone()
        }
    }

    /// Maximum total API response bytes the hosted bridge can read in one tool call.
    pub(crate) fn bounded(&self, bytes: usize) -> Self {
        Self {
            remaining: Some(Arc::new(Semaphore::new(bytes))),
            ..self.clone()
        }
    }

    pub fn base(&self) -> &str {
        self.base.as_str().trim_end_matches('/')
    }

    /// Asks the API's sign-in provider at `url`: a `GET`, or a `POST` of the encoded `form`.
    /// Redirects are not followed, and nothing of the person's session goes along.
    pub async fn fetch(&self, url: &Url, form: Option<String>) -> BridgeResult<Answer> {
        let request = Request::builder()
            .uri(url.as_str())
            .header(USER_AGENT, AGENT)
            .header("accept", "application/json");
        let request = match form {
            Some(form) => request
                .method(Method::POST)
                .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(Full::new(Bytes::from(form))),
            None => request.body(Full::default()),
        }
        .map_err(|error| BridgeError::Internal(error.to_string()))?;
        self.exchange(request, PROVIDER_LIMIT, PROVIDER_TIMEOUT)
            .await
    }

    async fn exchange(
        &self,
        request: Request<Full<Bytes>>,
        limit: usize,
        timeout: Duration,
    ) -> BridgeResult<Answer> {
        let exchange = async {
            let limit = self
                .remaining
                .as_ref()
                .map_or(limit, |left| limit.min(left.available_permits()));
            let full = || {
                BridgeError::Refused(
                    "This account exceeds the hosted sync limit. Use taskies-mcp on your device."
                        .into(),
                )
            };
            if limit == 0 {
                return Err(full());
            }
            let response = self
                .client
                .request(request)
                .await
                .map_err(|error| BridgeError::Network(error.to_string()))?;
            let status = response.status().as_u16();
            let bytes = Limited::new(response.into_body(), limit)
                .collect()
                .await
                .map_err(|error| {
                    if self.remaining.is_some() && error.is::<http_body_util::LengthLimitError>() {
                        full()
                    } else {
                        BridgeError::Network(error.to_string())
                    }
                })?
                .to_bytes();
            if let Some(left) = &self.remaining
                && left.forget_permits(bytes.len()) < bytes.len()
            {
                return Err(full());
            }
            let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            Ok(Answer { status, body })
        };
        tokio::time::timeout(timeout, exchange)
            .await
            .map_err(|_| BridgeError::Network("the server did not answer in time".into()))?
    }
}

impl Api for Server {
    async fn send_as(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<&Value>,
        agent: &str,
    ) -> BridgeResult<Answer> {
        let url = self
            .base
            .join(path.trim_start_matches('/'))
            .map_err(|error| BridgeError::Internal(error.to_string()))?;
        let uri: Uri = url
            .as_str()
            .parse()
            .map_err(|_| BridgeError::Usage("The server address is not a valid URL.".into()))?;
        let bytes = match body {
            Some(body) => Bytes::from(
                serde_json::to_vec(body)
                    .map_err(|error| BridgeError::Internal(error.to_string()))?,
            ),
            None => Bytes::new(),
        };
        let mut request = Request::builder()
            .method(method)
            .uri(uri)
            .header(CONTENT_TYPE, "application/json")
            .header(USER_AGENT, agent)
            .header("accept", "application/json, text/event-stream");
        if let Some(visitor) = self.visitor {
            request = request.header("x-forwarded-for", visitor.to_string());
        }
        if let Some(token) = token {
            let mut value = HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| BridgeError::Expired)?;
            value.set_sensitive(true);
            request = request.header(AUTHORIZATION, value);
        }
        let request = request
            .body(Full::new(bytes))
            .map_err(|error| BridgeError::Internal(error.to_string()))?;
        self.exchange(request, LIMIT, TIMEOUT).await
    }

    fn agent(&self) -> &str {
        AGENT
    }

    fn origin(&self) -> &str {
        &self.app
    }

    fn now(&self) -> i64 {
        jiff::Timestamp::now().as_millisecond()
    }

    fn fill(&self, bytes: &mut [u8]) {
        getrandom::fill(bytes).expect("the platform has a secure random generator");
    }

    /// On the blocking pool, so a sign-in never stalls the server's other requests.
    async fn compute<T: Send + 'static>(
        &self,
        step: impl FnOnce() -> T + Send + 'static,
    ) -> BridgeResult<T> {
        tokio::task::spawn_blocking(step)
            .await
            .map_err(|_| BridgeError::Internal("a sign-in step stopped".into()))
    }
}

/// A client configuration on aws-lc-rs that trusts `roots`. With rustls's `prefer-post-quantum`
/// feature the provider lists the hybrid post-quantum group `X25519MLKEM768` first, so the client
/// sends its key share in the first hello and falls back to `X25519` for servers without it.
fn config(roots: RootCertStore) -> BridgeResult<ClientConfig> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| BridgeError::Internal(error.to_string()))?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

/// Reads a server address: `https`, or `http` for `localhost` and loopback addresses only.
pub fn parse(base: &str) -> BridgeResult<Url> {
    read(base, false)
}

/// Reads a server address; `plain` allows `http` for every host.
fn read(base: &str, plain: bool) -> BridgeResult<Url> {
    let mut url = Url::parse(base.trim())
        .map_err(|_| BridgeError::Usage(format!("'{base}' is not a server address.")))?;
    let loopback = match url.host() {
        Some(Host::Domain(name)) => name == "localhost",
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    };
    match url.scheme() {
        "https" => {}
        "http" if loopback || plain => {}
        _ => {
            return Err(BridgeError::Usage(
                "The server address must start with https:// (http:// only for localhost).".into(),
            ));
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(BridgeError::Usage(
            "The server address must not hold a user name or password.".into(),
        ));
    }
    url.set_query(None);
    url.set_fragment(None);
    if !url.path().ends_with('/') {
        let path = format!("{}/", url.path());
        url.set_path(&path);
    }
    Ok(url)
}

#[cfg(test)]
#[path = "../tests/hosted/authelia.rs"]
mod authelia;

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
            let (roots, port, server) = serve(groups, r#"{"ok":true}"#).await;
            let base = parse(&format!("https://127.0.0.1:{port}")).expect("address");
            let client = Server::with_tls(base, config(roots).expect("configuration"));
            let answer = client
                .send(Method::GET, "/api/v1/sync", None, None)
                .await
                .expect("sent");
            assert_eq!(answer.status, 200);
            assert_eq!(answer.body["ok"], true);
            let group = server.await.expect("server");
            assert_eq!(group, Some(NamedGroup::X25519MLKEM768));
        }
    }

    #[test]
    fn addresses_need_https_off_loopback() {
        assert!(parse("https://tasks.example.com").is_ok());
        assert!(parse("http://localhost:3000").is_ok());
        assert!(parse("http://127.0.0.1:3000").is_ok());
        assert!(parse("http://[::1]:3000").is_ok());
        assert!(parse("http://tasks.example.com").is_err());
        assert!(parse("ftp://tasks.example.com").is_err());
        // Built, so the egress check does not read `me` as a host.
        let credentials = format!("https://{}@tasks.example.com", "me:secret");
        assert!(parse(&credentials).is_err());
    }

    #[test]
    fn paths_join_under_the_base() {
        let url = parse("https://example.com/taskies").expect("url");
        assert_eq!(
            url.join("api/v1/sync").expect("join").as_str(),
            "https://example.com/taskies/api/v1/sync"
        );
    }
}
