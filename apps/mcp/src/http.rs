//! The MCP server over HTTP (`docs/mcp.md`, "HTTP"): MCP's Streamable HTTP transport at
//! `POST /mcp` for many people at once, with its own OAuth authorization server
//! (`crate::oauth`). It runs on any machine and reaches the API as a sync client with each
//! person's own rsauth session, opened on its sign-in page; it never reads the database.
//!
//! The sign-in page signs in to the API over OPAQUE, or at the OpenID Connect provider the API
//! names (`crate::oidc`), so the session shows in the account's
//! session list and revoking it there ends the connection at the next tool call.
//! Only the local connector can use Only My Devices. Hosted tools request the API's
//! copy for one call at a time and seal every write as on stdio.
//!
//! It answers every request with one JSON object (no SSE stream, no sessions), which the
//! initialize-based protocol versions allow, so there is no GET stream: other methods get `405`.

use std::collections::HashMap;
use std::fmt;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Form, Query, Request, State};
use axum::http::header::{
    AUTHORIZATION, CACHE_CONTROL, CONTENT_SECURITY_POLICY, COOKIE, LOCATION, ORIGIN, SET_COOKIE,
    WWW_AUTHENTICATE, X_FRAME_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{Next, from_fn};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use rsauth::{IpRange, RateLimiter};
use serde_json::{Value, json};
use taskies_client::records::{Bindings, Cache};
use taskies_client::signin::{self, Session};
use taskies_client::{BridgeError, BridgeResult, Memory, sync};
use taskies_tools::rpc::{self, Call, MAX_BATCH, Outcome, Step, VERSIONS};
use tokio::sync::Semaphore;
use url::{Host, Url};
use zeroize::Zeroizing;

use crate::client::Server;
use crate::lines::{Line, Lines};
use crate::oauth::{Approval, Authority, Client, Grant, Refusal, Vault};
use crate::oidc::{self, Flow, Flows, Offer, Trip};
use crate::pages;

/// The largest request body.
const BODY_LIMIT: usize = 1024 * 1024;

/// All vault, sharing and sync responses combined, per hosted tool.
const TOOL_LIMIT: usize = 32 * 1024 * 1024;

/// The longest a sign-in waits for a free slot.
const WAIT: Duration = Duration::from_secs(20);

/// Limit concurrent sign-ins because password stretching runs on this machine.
const SIGN_INS: usize = 2;

/// How long the API's list of sign-in methods is kept.
const OFFER_LIFETIME: Duration = Duration::from_secs(60);

/// The fields of the authorization request that a sign-in at the provider keeps.
const KEPT: [&str; 9] = [
    "client_id",
    "redirect_uri",
    "response_type",
    "code_challenge",
    "code_challenge_method",
    "state",
    "resource",
    "scope",
    "read_only",
];

const LOCAL: &str =
    "Only My Devices requires the local connector. Run taskies-mcp on your own device using stdio.";
const BUSY: &str = "This server is busy signing other people in. Try again in a moment.";
const FULL: &str = "This server holds as many connections as it can. Try again later.";
const PENDING: &str =
    "This account waits for an administrator's approval. Try again once it is approved.";
const CROWDED: &str = "Too many requests of this account are open. Try again in a moment.";
const LOST: &str = "This sign-in was not started in this browser, or it took too long. Start again from your AI app.";

/// The options of `taskies-mcp http`.
pub struct Options {
    /// The address to listen on.
    pub listen: SocketAddr,
    /// The Taskies API (`https://tasks.example.com`).
    pub server: String,
    /// The address people open Taskies at, when it is not `server`'s.
    pub app: Option<String>,
    /// The address AI clients reach this server at (`https://mcp.tasks.example.com`): the OAuth
    /// issuer and the base of the resource `/mcp`.
    pub url: String,
    /// Allow plain `http://` to a server that is not on this machine (a private network).
    pub plain: bool,
    /// Origins that may call `/mcp` from a browser; any other `Origin` header is refused.
    pub origins: Vec<String>,
    /// Reverse proxies allowed to report the original visitor's address.
    pub proxies: Vec<IpRange>,
}

impl fmt::Debug for Options {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Options")
            .field("plain", &self.plain)
            .field("origins", &self.origins.len())
            .field("proxies", &self.proxies.len())
            .finish_non_exhaustive()
    }
}

struct Hosted {
    server: Server,
    /// The public address without a trailing slash.
    url: String,
    origins: Vec<String>,
    authority: Authority,
    signing: Semaphore,
    tools: Semaphore,
    lines: Lines,
    proxies: Vec<IpRange>,
    attempts: RateLimiter,
    /// Sign-ins at the API's OpenID Connect provider that are under way.
    flows: Flows,
    /// The API's sign-in methods, kept a while so page views do not each cost it a request.
    offer: tokio::sync::Mutex<Option<(Offer, Instant)>>,
}

impl Hosted {
    fn new(
        server: Server,
        url: &str,
        origins: Vec<String>,
        proxies: Vec<IpRange>,
    ) -> BridgeResult<Arc<Self>> {
        let hosted = Arc::new(Self {
            server,
            url: public(url)?,
            origins,
            authority: Authority::default(),
            signing: Semaphore::new(SIGN_INS),
            tools: Semaphore::new(1),
            lines: Lines::default(),
            proxies,
            attempts: attempts(),
            flows: Flows::default(),
            offer: tokio::sync::Mutex::default(),
        });
        // A quiet server still releases expired sessions. Do not keep a dropped router alive.
        let weak = Arc::downgrade(&hosted);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Some(hosted) = weak.upgrade() else { break };
                hosted.sign_out(hosted.authority.sweep());
            }
        });
        Ok(hosted)
    }

    fn resource(&self) -> String {
        format!("{}/mcp", self.url)
    }

    /// The redirect URI registered at the OpenID Connect provider.
    fn callback(&self) -> String {
        format!("{}/callback", self.url)
    }

    /// The cookie that ties a sign-in to its browser. The `__Host-` prefix keeps other hosts of
    /// the domain from setting it; it needs `https`.
    fn cookie(&self) -> &'static str {
        if self.url.starts_with("https:") {
            "__Host-taskies-mcp"
        } else {
            "taskies-mcp"
        }
    }

    /// Keeps a sign-in under way and returns the `Set-Cookie` value for its browser. `Lax`, as
    /// the provider's redirect back is a navigation from another site.
    fn keep(&self, flow: Flow) -> String {
        let value = self.flows.keep(flow);
        let secure = if self.url.starts_with("https:") {
            "; Secure"
        } else {
            ""
        };
        format!(
            "{}={value}; Path=/; HttpOnly; SameSite=Lax{secure}",
            self.cookie()
        )
    }

    async fn offer(&self) -> BridgeResult<Offer> {
        let mut kept = self.offer.lock().await;
        if let Some((offer, since)) = kept.as_ref()
            && since.elapsed() < OFFER_LIFETIME
        {
            return Ok(offer.clone());
        }
        let offer = oidc::offer(&self.server).await?;
        *kept = Some((offer.clone(), Instant::now()));
        Ok(offer)
    }

    /// Signs sessions out in the background (grants that ended, sign-ins that did not finish).
    fn sign_out(self: &Arc<Self>, sessions: Vec<Zeroizing<String>>) {
        for session in sessions {
            let hosted = Arc::clone(self);
            tokio::spawn(async move { signin::sign_out(&hosted.server, &session).await });
        }
    }
}

/// The session expired, was revoked, or its encryption changed: the request gets `401`.
struct Unauthorized;

/// Serves until the process gets `SIGTERM` or Ctrl-C.
pub async fn serve(options: Options) -> BridgeResult<()> {
    let server = if options.plain {
        Server::internal(&options.server)?
    } else {
        Server::new(&options.server)?
    };
    let server = match &options.app {
        Some(app) => server.opened_at(app)?,
        None => server,
    };
    let listener = tokio::net::TcpListener::bind(options.listen)
        .await
        .map_err(|error| {
            BridgeError::Usage(format!("Cannot listen on {}: {error}", options.listen))
        })?;
    let app = hosted_router(server, &options.url, options.origins, options.proxies)?;
    tracing::info!(listen = %options.listen, url = %options.url, "mcp.http.listening");
    taskies_http::serve(listener, app, taskies_http::Limits::default(), stop())
        .await
        .map_err(|error| BridgeError::Internal(error.to_string()))
}

async fn deadline(request: Request, next: Next) -> Response {
    let seconds = if request.uri().path() == "/mcp" {
        180
    } else {
        60
    };
    tokio::time::timeout(Duration::from_secs(seconds), next.run(request))
        .await
        .unwrap_or_else(|_| StatusCode::REQUEST_TIMEOUT.into_response())
}

fn attempts() -> RateLimiter {
    RateLimiter::per(
        Arc::new(rsauth::ports::SystemClock),
        10,
        Duration::from_secs(15 * 60).try_into().expect("15 minutes"),
    )
}

type Peer = Option<Extension<ConnectInfo<SocketAddr>>>;

fn visitor(peer: Peer, headers: &HeaderMap, trusted: &[IpRange]) -> Option<IpAddr> {
    let forwarded = headers
        .get_all("x-forwarded-for")
        .iter()
        .map(|header| String::from_utf8_lossy(header.as_bytes()))
        .collect::<Vec<_>>();
    rsauth::client_ip(
        peer.map(|Extension(ConnectInfo(addr))| addr.ip()),
        forwarded.iter().map(AsRef::as_ref),
        trusted,
    )
}

/// The routes, for `serve` and tests. `url` is the public address (see [`Options::url`]).
pub fn router(server: Server, url: &str, origins: Vec<String>) -> BridgeResult<Router> {
    hosted_router(server, url, origins, Vec::new())
}

fn hosted_router(
    server: Server,
    url: &str,
    origins: Vec<String>,
    proxies: Vec<IpRange>,
) -> BridgeResult<Router> {
    let hosted = Hosted::new(server, url, origins, proxies)?;
    Ok(Router::new()
        .route("/mcp", post(mcp))
        .route("/.well-known/oauth-protected-resource", get(resource))
        .route("/.well-known/oauth-protected-resource/mcp", get(resource))
        .route("/.well-known/oauth-authorization-server", get(metadata))
        .route("/register", post(register))
        .route("/authorize", get(authorize).post(sign_in))
        .route("/callback", get(callback))
        .route("/token", post(token))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(from_fn(deadline))
        .with_state(hosted))
}

/// Reads the public address: `https`, or `http` on a loopback address, at the root of its host.
fn public(url: &str) -> BridgeResult<String> {
    let parsed = Url::parse(url.trim())
        .map_err(|_| BridgeError::Usage(format!("'{url}' is not an address.")))?;
    let loopback = match parsed.host() {
        Some(Host::Domain(name)) => name == "localhost",
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    };
    let scheme = parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback);
    let root = parsed.path() == "/" && parsed.query().is_none() && parsed.fragment().is_none();
    if !scheme || !root || !parsed.username().is_empty() {
        return Err(BridgeError::Usage(
            "--url must be the https:// address of this server's own host, without a path (http:// only for localhost).".into(),
        ));
    }
    Ok(parsed.as_str().trim_end_matches('/').to_owned())
}

async fn stop() {
    let interrupt = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = interrupt => {}
        () = terminate => {}
    }
}

// --- Discovery ---

/// Protected resource metadata (RFC 9728).
async fn resource(State(hosted): State<Arc<Hosted>>) -> Response {
    Json(json!({
        "resource": hosted.resource(),
        "authorization_servers": [hosted.url],
        "bearer_methods_supported": ["header"],
        "resource_name": "Taskies",
    }))
    .into_response()
}

/// Authorization server metadata (RFC 8414).
async fn metadata(State(hosted): State<Arc<Hosted>>) -> Response {
    let url = &hosted.url;
    Json(json!({
        "issuer": url,
        "authorization_endpoint": format!("{url}/authorize"),
        "token_endpoint": format!("{url}/token"),
        "registration_endpoint": format!("{url}/register"),
        "response_types_supported": ["code"],
        "response_modes_supported": ["query"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"],
        "authorization_response_iss_parameter_supported": true,
    }))
    .into_response()
}

/// Dynamic client registration (RFC 7591), open to every client: the id encodes the request.
async fn register(body: Bytes) -> Response {
    let Ok(request) = serde_json::from_slice::<Value>(&body) else {
        let refusal = Refusal::new("invalid_client_metadata", "The body is not JSON.");
        return (StatusCode::BAD_REQUEST, Json(refusal.body())).into_response();
    };
    match Client::register(&request) {
        Ok((id, client)) => {
            tracing::info!(client = %client.name, "mcp.oauth.client-registered");
            let issued = jiff::Timestamp::now().as_second();
            let body = json!({
                "client_id": id,
                "client_id_issued_at": issued,
                "client_name": client.name,
                "redirect_uris": client.redirects,
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none",
            });
            (StatusCode::CREATED, Json(body)).into_response()
        }
        Err(refusal) => (StatusCode::BAD_REQUEST, Json(refusal.body())).into_response(),
    }
}

// --- Authorization ---

/// An authorization request that passed every check.
struct Checked {
    client_id: String,
    client: Client,
    redirect: String,
    state: Option<String>,
    challenge: String,
    resource: Option<String>,
    scope: Option<String>,
    host: String,
}

impl Checked {
    /// The user agent the account's session list shows for this connection.
    fn agent(&self) -> String {
        format!("taskies-mcp ({})", self.client.name)
    }
}

/// Checks an authorization request. A failure shows on a page of its own and never redirects:
/// anyone can register a client with any redirect URI, so redirecting errors without a person's
/// sign-in would make this server an open redirector.
fn check(hosted: &Hosted, params: &HashMap<String, String>) -> Result<Checked, String> {
    let value = |name: &str| params.get(name).filter(|value| !value.is_empty()).cloned();
    let client_id = value("client_id").unwrap_or_default();
    let Some(client) = Client::read(&client_id) else {
        return Err(
            "This app is not registered with this server. Remove the connector from the app and add it again.".into(),
        );
    };
    let Some(redirect) = value("redirect_uri").filter(|uri| client.redirects_to(uri)) else {
        return Err("The app asked to send the result to an address it did not register.".into());
    };
    let state = value("state");
    if value("response_type").as_deref() != Some("code") {
        return Err("The app asked for a sign-in flow this server does not offer.".into());
    }
    let challenge = value("code_challenge");
    let Some(challenge) =
        challenge.filter(|_| value("code_challenge_method").as_deref() == Some("S256"))
    else {
        return Err(
            "The app did not protect the sign-in with PKCE (S256), which this server requires."
                .into(),
        );
    };
    let resource = value("resource");
    if let Some(asked) = &resource
        && asked.trim_end_matches('/') != hosted.resource()
        && asked.trim_end_matches('/') != hosted.url
    {
        return Err("The app asked for access to another server.".into());
    }
    let host = Url::parse(&redirect)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .unwrap_or_default();
    Ok(Checked {
        client_id,
        client,
        redirect,
        state,
        challenge,
        resource,
        scope: value("scope"),
        host,
    })
}

/// The sign-in page.
async fn authorize(
    State(hosted): State<Arc<Hosted>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    match check(&hosted, &params) {
        Ok(checked) => match hosted.offer().await {
            Ok(offer) => form(&hosted, &checked, &offer, None, "", StatusCode::OK),
            Err(error) => unreachable(&error),
        },
        Err(message) => html(StatusCode::BAD_REQUEST, pages::problem(&message)),
    }
}

fn form(
    hosted: &Hosted,
    checked: &Checked,
    offer: &Offer,
    error: Option<&str>,
    username: &str,
    status: StatusCode,
) -> Response {
    let request = pages::Request {
        client_id: &checked.client_id,
        client_name: &checked.client.name,
        redirect_uri: &checked.redirect,
        state: checked.state.as_deref(),
        code_challenge: &checked.challenge,
        resource: checked.resource.as_deref(),
        scope: checked.scope.as_deref(),
        host: &checked.host,
        server: hosted.server.base(),
        password: offer.password,
        provider: offer.provider.as_ref().map(|offered| offered.name.as_str()),
    };
    html(status, pages::authorize(&request, error, username))
}

fn html(status: StatusCode, body: String) -> Response {
    let mut response = (status, Html(body)).into_response();
    let headers = response.headers_mut();
    if let Ok(policy) = HeaderValue::from_str(&pages::POLICY) {
        headers.insert(CONTENT_SECURITY_POLICY, policy);
    }
    headers.insert(X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// `redirect` with `params` added to its query, and the issuer (RFC 9207). The redirect URI was
/// registered, so it parses.
fn with_query(redirect: &str, issuer: &str, params: &[(&str, Option<&str>)]) -> String {
    let Ok(mut url) = Url::parse(redirect) else {
        return redirect.to_owned();
    };
    {
        let mut query = url.query_pairs_mut();
        for (name, value) in params {
            if let Some(value) = value {
                query.append_pair(name, value);
            }
        }
        query.append_pair("iss", issuer);
    }
    url.into()
}

/// `303` to `location`.
fn see(location: &str) -> Response {
    match HeaderValue::from_str(location) {
        Ok(location) => (
            StatusCode::SEE_OTHER,
            [
                (LOCATION, location),
                (CACHE_CONTROL, HeaderValue::from_static("no-store")),
            ],
        )
            .into_response(),
        Err(_) => html(
            StatusCode::BAD_REQUEST,
            pages::problem("The redirect address is not valid."),
        ),
    }
}

/// The refusal of a post that another site's page made: only this server's own pages may.
fn foreign(hosted: &Hosted, headers: &HeaderMap) -> Option<Response> {
    let origin = headers.get(ORIGIN)?;
    (origin.as_bytes() != hosted.url.as_bytes()).then(|| {
        html(
            StatusCode::FORBIDDEN,
            pages::problem("This sign-in came from another site."),
        )
    })
}

/// The sign-in form's post: signs in to the API with the password and sends
/// the code back, or sends the browser to the API's OpenID Connect provider.
async fn sign_in(
    State(hosted): State<Arc<Hosted>>,
    peer: Peer,
    headers: HeaderMap,
    Form(params): Form<HashMap<String, String>>,
) -> Response {
    if let Some(refused) = foreign(&hosted, &headers) {
        return refused;
    }
    // A cached copy of the retired form cannot enroll a new vault or unlock one.
    if params.contains_key("secret") {
        return html(StatusCode::BAD_REQUEST, pages::problem(LOCAL));
    }
    let checked = match check(&hosted, &params) {
        Ok(checked) => checked,
        Err(message) => return html(StatusCode::BAD_REQUEST, pages::problem(&message)),
    };
    let offer = match hosted.offer().await {
        Ok(offer) => offer,
        Err(error) => return unreachable(&error),
    };
    let address = visitor(peer, &headers, &hosted.proxies);
    if hosted.attempts.check(address).is_err() {
        return form(
            &hosted,
            &checked,
            &offer,
            Some("Too many sign-in attempts. Try again later."),
            "",
            StatusCode::TOO_MANY_REQUESTS,
        );
    }
    if params.get("method").map(String::as_str) == Some("provider") {
        return leave(&hosted, &checked, &offer, params).await;
    }
    let username = params
        .get("username")
        .map(|name| name.trim())
        .unwrap_or_default();
    let password = Zeroizing::new(params.get("password").cloned().unwrap_or_default());
    let again = |message: &str, status: StatusCode| {
        form(&hosted, &checked, &offer, Some(message), username, status)
    };
    if username.is_empty() || password.is_empty() {
        return again("Enter your username and password.", StatusCode::BAD_REQUEST);
    }
    // Waits a little for a free slot, so a few slow or failed sign-ins do not turn people away.
    let Ok(Ok(_permit)) = tokio::time::timeout(WAIT, hosted.signing.acquire()).await else {
        return again(BUSY, StatusCode::TOO_MANY_REQUESTS);
    };
    let (room, ended) = hosted.authority.room();
    hosted.sign_out(ended);
    if !room {
        return again(FULL, StatusCode::SERVICE_UNAVAILABLE);
    }
    // The device token is not kept: here it would stand for everybody who uses this server.
    let agent = checked.agent();
    let server = hosted.server.for_visitor(address);
    let session = match signin::password(&server, username, &password, None, &agent).await {
        Ok(signed) => signed.session,
        Err(error) => return again(&readable(&error), StatusCode::UNAUTHORIZED),
    };
    approve(&hosted, &checked, params.contains_key("read_only"), session).await
}

/// Both sign-in methods check the account before issuing a code. No vault key
/// is requested until a tool runs.
async fn approve(
    hosted: &Arc<Hosted>,
    checked: &Checked,
    read_only: bool,
    session: Session,
) -> Response {
    if session.pending {
        signin::sign_out(&hosted.server, &session.token).await;
        return html(StatusCode::FORBIDDEN, pages::problem(PENDING));
    }
    let kid = match server_key_id(&hosted.server, &session.token).await {
        Ok(kid) => kid,
        Err(error) => {
            signin::sign_out(&hosted.server, &session.token).await;
            let status = if matches!(error, BridgeError::Locked) {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::UNAUTHORIZED
            };
            return html(status, pages::problem(&readable(&error)));
        }
    };
    let access = if read_only {
        rpc::Access::ReadOnly
    } else {
        rpc::Access::Full
    };
    let approval = Approval {
        client: checked.client_id.clone(),
        redirect: checked.redirect.clone(),
        challenge: checked.challenge.clone(),
        grant: Grant {
            session: session.token,
            kid,
            access,
            client: checked.client_id.clone(),
            account: session.account,
            vault: tokio::sync::Mutex::default(),
        },
    };
    let (result, ended) = hosted.authority.approve(approval);
    hosted.sign_out(ended);
    match result {
        Ok(code) => {
            tracing::info!(client = %checked.client.name, read_only, "mcp.oauth.signed-in");
            see(&with_query(
                &checked.redirect,
                &hosted.url,
                &[("code", Some(&code)), ("state", checked.state.as_deref())],
            ))
        }
        Err(session) => {
            signin::sign_out(&hosted.server, &session).await;
            html(StatusCode::SERVICE_UNAVAILABLE, pages::problem(FULL))
        }
    }
}

// --- OpenID Connect ---

/// Sends the browser to the API's OpenID Connect provider and remembers the request under a
/// cookie of this browser.
async fn leave(
    hosted: &Arc<Hosted>,
    checked: &Checked,
    offer: &Offer,
    mut request: HashMap<String, String>,
) -> Response {
    let again =
        |message: &str, status: StatusCode| form(hosted, checked, offer, Some(message), "", status);
    let Some(provider) = offer.provider.clone() else {
        return again(
            "This server does not offer that way to sign in.",
            StatusCode::BAD_REQUEST,
        );
    };
    request.retain(|name, _| KEPT.contains(&name.as_str()));
    if !Flows::fits(&request) {
        return html(
            StatusCode::BAD_REQUEST,
            pages::problem("The app's request is too long."),
        );
    }
    let name = provider.name.clone();
    match oidc::start(&hosted.server, provider, hosted.callback()).await {
        Ok((url, trip)) => {
            let cookie = hosted.keep(Flow { request, trip });
            with_cookie(see(url.as_str()), &cookie)
        }
        Err(error) => {
            tracing::warn!(error = %error, "mcp.oidc.start-failed");
            again(
                &format!("{name} cannot be reached. Try again later."),
                StatusCode::BAD_GATEWAY,
            )
        }
    }
}

/// Redeems the provider's answer and checks the same account policy as password sign-in.
async fn callback(
    State(hosted): State<Arc<Hosted>>,
    peer: Peer,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let Some((request, checked, trip)) = resume(&hosted, &headers) else {
        return html(StatusCode::BAD_REQUEST, pages::problem(LOST));
    };
    let offer = match hosted.offer().await {
        Ok(offer) => offer,
        Err(error) => return unreachable(&error),
    };
    let again = |message: &str, status: StatusCode| {
        form(&hosted, &checked, &offer, Some(message), "", status)
    };
    let server = hosted
        .server
        .for_visitor(visitor(peer, &headers, &hosted.proxies));
    let session = match oidc::redeem(&server, &trip, &params, &checked.agent()).await {
        Ok(session) => session,
        Err(error) => return again(&readable(&error), StatusCode::UNAUTHORIZED),
    };
    approve(
        &hosted,
        &checked,
        request.contains_key("read_only"),
        session,
    )
    .await
}

/// Takes the sign-in that this browser's cookie names, with its request checked again.
fn resume(
    hosted: &Hosted,
    headers: &HeaderMap,
) -> Option<(HashMap<String, String>, Checked, Trip)> {
    let prefix = format!("{}=", hosted.cookie());
    let cookie = headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .find_map(|pair| pair.trim().strip_prefix(&prefix))?;
    let Flow { request, trip } = hosted.flows.take(cookie)?;
    let checked = check(hosted, &request).ok()?;
    Some((request, checked, trip))
}

fn with_cookie(mut response: Response, cookie: &str) -> Response {
    if let Ok(value) = HeaderValue::from_str(cookie) {
        response.headers_mut().insert(SET_COOKIE, value);
    }
    response
}

/// The page while the API does not answer.
fn unreachable(error: &BridgeError) -> Response {
    tracing::warn!(error = %error, "mcp.oauth.server-unreachable");
    html(
        StatusCode::BAD_GATEWAY,
        pages::problem("The Taskies server could not be reached. Try again later."),
    )
}

/// A sign-in failure in words for the page; server details stay in the log.
fn readable(error: &BridgeError) -> String {
    match error {
        BridgeError::Usage(message) => message.clone(),
        BridgeError::SecondStep => "This account needs a second sign-in step, which this sign-in page does not offer yet. Use taskies-mcp on your own device with a session token instead.".into(),
        BridgeError::KeyChanged => "The account's encryption key changed. Start again from your AI app.".into(),
        BridgeError::NotSetUp | BridgeError::Tampered => error.to_string(),
        BridgeError::Locked => LOCAL.into(),
        BridgeError::Server { status: 429, .. } => "Too many sign-in attempts. Wait a while and try again.".into(),
        other => {
            tracing::warn!(error = %other, "mcp.oauth.sign-in-failed");
            "The Taskies server could not sign you in. Try again later.".into()
        }
    }
}

/// Only sign-in can initialize a new account. Tool calls and refreshes can never do so.
async fn server_key_id(server: &Server, token: &str) -> BridgeResult<String> {
    sync::setup(server, token, &Memory::default()).await?;
    let header = sync::vault(server, token)
        .await?
        .ok_or(BridgeError::NotSetUp)?;
    if header.access() != rsauth::vault::Access::Server {
        return Err(BridgeError::Locked);
    }
    Ok(header.kid)
}

/// The token endpoint: the code exchange with PKCE and the refresh grant.
async fn token(
    State(hosted): State<Arc<Hosted>>,
    Form(params): Form<HashMap<String, String>>,
) -> Response {
    let value = |name: &str| params.get(name).map(String::as_str).unwrap_or_default();
    let result = match value("grant_type") {
        "authorization_code" => {
            let (result, ended) = hosted.authority.exchange(
                value("code"),
                value("client_id"),
                value("redirect_uri"),
                value("code_verifier"),
            );
            hosted.sign_out(ended);
            result
        }
        "refresh_token" => refresh(&hosted, value("refresh_token"), value("client_id")).await,
        _ => Err(Refusal::new(
            "unsupported_grant_type",
            "Use authorization_code or refresh_token.",
        )),
    };
    let (status, body) = match result {
        Ok(tokens) => (StatusCode::OK, tokens.body()),
        Err(refusal) => (StatusCode::BAD_REQUEST, refusal.body()),
    };
    (
        status,
        [
            (CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (
                axum::http::header::PRAGMA,
                HeaderValue::from_static("no-cache"),
            ),
        ],
        Json(body),
    )
        .into_response()
}

/// The refresh grant, after checking the session with the API: a revoked session ends the
/// grant here too, not only at the next tool call.
async fn refresh(
    hosted: &Arc<Hosted>,
    token: &str,
    client: &str,
) -> Result<crate::oauth::Tokens, Refusal> {
    let refused = || Refusal::new("invalid_grant", "The refresh token is unknown or used.");
    let (id, grant) = hosted.authority.holder(token).map_err(|ended| {
        hosted.sign_out(ended);
        refused()
    })?;
    match sync::vault(&hosted.server, &grant.session).await {
        Err(BridgeError::Expired) => {
            hosted.authority.end(&id);
            tracing::info!("mcp.oauth.session-ended");
            return Err(Refusal::new(
                "invalid_grant",
                "The Taskies session ended. Sign in again.",
            ));
        }
        Err(error) => {
            tracing::warn!(error = %error, "mcp.oauth.refresh-check-failed");
            return Err(Refusal::new(
                "temporarily_unavailable",
                "The Taskies server could not be reached. Try again later.",
            ));
        }
        Ok(Some(header))
            if header.kid == grant.kid && header.access() == rsauth::vault::Access::Server => {}
        Ok(_) => {
            if let Some(ended) = hosted.authority.end(&id) {
                hosted.sign_out(vec![ended.session.clone()]);
            }
            return Err(Refusal::new(
                "invalid_grant",
                "The account changed. Sign in again.",
            ));
        }
    }
    let (result, ended) = hosted.authority.refresh(token, client);
    hosted.sign_out(ended);
    result
}

// --- MCP ---

async fn mcp(State(hosted): State<Arc<Hosted>>, headers: HeaderMap, body: Bytes) -> Response {
    // Web pages must not reach it through a person's browser (DNS rebinding, `docs/mcp.md`).
    if let Some(origin) = headers.get(ORIGIN)
        && !hosted
            .origins
            .iter()
            .any(|allowed| origin.as_bytes() == allowed.as_bytes())
    {
        return reply(
            StatusCode::FORBIDDEN,
            rpc::failure(Value::Null, rpc::INVALID_REQUEST, "Origin not allowed."),
        );
    }
    let Some(token) = bearer(&headers) else {
        return unauthorized(&hosted);
    };
    let (id, grant) = match hosted.authority.grant(&token) {
        Ok(grant) => grant,
        Err(ended) => {
            hosted.sign_out(ended);
            return unauthorized(&hosted);
        }
    };
    let Some(line) = hosted.lines.join(&grant.account) else {
        return reply(
            StatusCode::TOO_MANY_REQUESTS,
            rpc::failure(Value::Null, rpc::INVALID_REQUEST, CROWDED),
        );
    };
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return reply(StatusCode::BAD_REQUEST, rpc::unparsable());
    };
    if let Some(version) = headers
        .get("mcp-protocol-version")
        .and_then(|value| value.to_str().ok())
        && !VERSIONS.contains(&version)
        && message.get("method").and_then(Value::as_str) != Some("initialize")
    {
        return reply(StatusCode::BAD_REQUEST, rpc::unsupported(version));
    }
    let answer = match message {
        Value::Array(batch) if batch.is_empty() || batch.len() > MAX_BATCH => {
            return reply(StatusCode::BAD_REQUEST, rpc::oversized(batch.len()));
        }
        Value::Array(batch) => {
            let mut answers = Vec::new();
            for item in batch {
                match handle(&hosted, &id, &grant, &line, item).await {
                    Ok(answer) => answers.extend(answer),
                    Err(Unauthorized) => return unauthorized(&hosted),
                }
            }
            (!answers.is_empty()).then_some(Value::Array(answers))
        }
        single => match handle(&hosted, &id, &grant, &line, single).await {
            Ok(answer) => answer,
            Err(Unauthorized) => return unauthorized(&hosted),
        },
    };
    match answer {
        Some(answer) => Json(answer).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let token = value.strip_prefix("Bearer ")?.trim();
    (!token.is_empty()).then(|| token.to_owned())
}

fn reply(status: StatusCode, body: Value) -> Response {
    (status, Json(body)).into_response()
}

/// `401` with the protected resource metadata, so the client starts the sign-in (RFC 9728, 5.1).
fn unauthorized(hosted: &Hosted) -> Response {
    let challenge = format!(
        r#"Bearer resource_metadata="{}/.well-known/oauth-protected-resource/mcp""#,
        hosted.url
    );
    let body = json!({ "error": { "message": "Sign in to Taskies to use this server.", "code": "UNAUTHORIZED" } });
    let mut response = (StatusCode::UNAUTHORIZED, Json(body)).into_response();
    if let Ok(value) = HeaderValue::from_str(&challenge) {
        response.headers_mut().insert(WWW_AUTHENTICATE, value);
    }
    response
}

/// Answers one JSON-RPC message; `None` for notifications and responses (nothing to answer).
async fn handle(
    hosted: &Arc<Hosted>,
    id: &[u8; 32],
    grant: &Grant,
    line: &Line,
    message: Value,
) -> Result<Option<Value>, Unauthorized> {
    let call = match rpc::handle(message, grant.access) {
        Step::Silent => return Ok(None),
        Step::Answer(answer) => return Ok(Some(answer)),
        Step::Call(call) => call,
    };
    let outcome = match tool(hosted, id, grant, line, &call).await {
        Ok(outcome) => outcome,
        Err(BridgeError::Expired | BridgeError::KeyChanged) => return Err(Unauthorized),
        Err(
            error @ (BridgeError::Network(_) | BridgeError::Internal(_) | BridgeError::Store(_)),
        ) => {
            tracing::error!(tool = %call.name, error = %error, "mcp.http.tool-failed");
            Outcome::Failed
        }
        Err(error) => Outcome::Refused(error.to_string()),
    };
    if let Outcome::Done(_) = outcome {
        tracing::info!(tool = %call.name, "mcp.http.tool-called");
    }
    Ok(Some(rpc::answer(call, outcome)))
}

/// Runs a tool on the grant's records. Every call asks the API for the vault first, so a revoked
/// session stops at once, and a vault under another key ends the grant: the person signs in again.
async fn tool(
    hosted: &Arc<Hosted>,
    id: &[u8; 32],
    grant: &Grant,
    line: &Line,
    call: &Call,
) -> BridgeResult<Outcome> {
    let _turn = line.lock().await;
    let _slot = hosted
        .tools
        .acquire()
        .await
        .map_err(|_| BridgeError::Expired)?;
    let server = hosted.server.bounded(TOOL_LIMIT);
    let result = run_tool(&server, grant, call).await;
    match result {
        Err(BridgeError::Expired) => {
            hosted.authority.end(id);
            tracing::info!("mcp.oauth.session-ended");
            Err(BridgeError::Expired)
        }
        Err(
            BridgeError::KeyChanged
            | BridgeError::NotSetUp
            | BridgeError::Locked
            | BridgeError::StartedOver,
        ) => {
            if let Some(ended) = hosted.authority.end(id) {
                hosted.sign_out(vec![ended.session.clone()]);
            }
            tracing::warn!("mcp.oauth.vault-changed");
            Err(BridgeError::KeyChanged)
        }
        other => other,
    }
}

async fn run_tool(server: &Server, grant: &Grant, call: &Call) -> BridgeResult<Outcome> {
    let mut vault = grant.vault.lock().await;
    let Vault { memory, bindings } = &mut *vault;
    let (keys, checked) = sync::follow(server, &grant.session, None, memory).await?;
    if keys.kid().to_string() != grant.kid
        || checked.access() != Some(rsauth::vault::Access::Server)
    {
        return Err(BridgeError::KeyChanged);
    }
    *memory = checked;
    let mut opened = sync::sealed(server, &grant.session, keys, memory).await?;
    opened.swap_bindings(bindings);
    let active = ActiveRecords(&mut opened, bindings);
    sync::run(server, &grant.session, active.0, call).await
}

/// Return only checked ownership bindings on cancellation, timeout or completion.
/// The local cache with its data keys drops immediately afterwards.
struct ActiveRecords<'a>(&'a mut Cache, &'a mut Bindings);

impl Drop for ActiveRecords<'_> {
    fn drop(&mut self) {
        self.0.discard_records();
        self.0.swap_bindings(self.1);
    }
}

#[cfg(test)]
#[path = "../tests/hosted/http.rs"]
mod tests;
