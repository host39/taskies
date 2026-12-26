//! The OAuth 2.1 authorization server of the HTTP transport (`docs/mcp.md`, "Sign-In"), as MCP's
//! authorization spec asks of a server: dynamic client registration (RFC 7591), the
//! authorization code grant with PKCE (S256 only), and refresh tokens that rotate.
//!
//! Everything lives in memory. A sign-in on the authorize page becomes a [`Grant`]: the account's
//! rsauth session and its vault state. Server-managed keys live only during a call. The
//! access and refresh tokens map to the grant; a restart drops every grant, and people sign in
//! again. Tokens are random and stored as SHA-256 hashes only.
//!
//! Clients need no storage either: a registration is open to anyone (RFC 7591 without an initial
//! access token), so the client id is the registration itself, encoded. That keeps registered
//! clients valid across restarts.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rsauth::base64url::{decode, encode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use taskies_client::Memory;
use taskies_client::records::Bindings;
use taskies_tools::rpc::Access;
use tokio::time::Instant;
use url::{Host, Url};
use zeroize::Zeroizing;

/// How long an authorization code is good for.
const CODE_LIFETIME: Duration = Duration::from_secs(60);
/// How long an access token is good for; the client refreshes it after.
pub const ACCESS_LIFETIME: Duration = Duration::from_secs(60 * 60);
/// A grant unused this long ends.
const IDLE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// The most grants (signed-in connections) at a time.
pub const GRANTS: usize = 1024;
/// The most grants of one account; a new sign-in past it ends the account's oldest.
pub const PER_ACCOUNT: usize = 10;
/// The most authorization codes waiting for their exchange.
const CODES: usize = 256;
/// Never forget an earlier credential while its grant is live. Require a new sign-in
/// instead of keeping an unbounded history for a frequently refreshed grant.
const MAX_ROTATIONS: usize = 1024;
/// The prefix of client ids, with the format's version.
const CLIENT_PREFIX: &str = "tmc1.";
/// Limits of a registration.
const NAME_LENGTH: usize = 100;
const REDIRECTS: usize = 5;
const REDIRECT_LENGTH: usize = 512;

/// A registered client, read from its id.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Client {
    #[serde(rename = "n")]
    pub name: String,
    #[serde(rename = "r")]
    pub redirects: Vec<String>,
}

/// A refused OAuth request: the error code and a readable description (RFC 6749, 5.2).
#[derive(Debug, PartialEq)]
pub struct Refusal {
    pub code: &'static str,
    pub description: String,
}

impl Refusal {
    pub fn new(code: &'static str, description: impl Into<String>) -> Self {
        Self {
            code,
            description: description.into(),
        }
    }

    pub fn body(&self) -> Value {
        json!({ "error": self.code, "error_description": self.description })
    }
}

impl Client {
    /// Reads a registration request (RFC 7591) and returns the client id and the client. Only
    /// public clients: `token_endpoint_auth_method` must be `none` (or left out).
    pub fn register(request: &Value) -> Result<(String, Self), Refusal> {
        let invalid = |message: &str| Refusal::new("invalid_client_metadata", message);
        if let Some(method) = request.get("token_endpoint_auth_method")
            && method.as_str() != Some("none")
        {
            return Err(invalid(
                "Only public clients (token_endpoint_auth_method none) can register.",
            ));
        }
        let name = request
            .get("client_name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or("An AI client");
        // Printable ASCII only: the name goes into the user agent of the account's session.
        let name: String = name
            .chars()
            .filter(|character| character.is_ascii_graphic() || *character == ' ')
            .take(NAME_LENGTH)
            .collect();
        let name = if name.trim().is_empty() {
            "An AI client".to_owned()
        } else {
            name
        };
        let redirects: Vec<String> = request
            .get("redirect_uris")
            .and_then(Value::as_array)
            .map(|uris| {
                uris.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        if redirects.is_empty() || redirects.len() > REDIRECTS {
            return Err(Refusal::new(
                "invalid_redirect_uri",
                format!("Register one to {REDIRECTS} redirect URIs."),
            ));
        }
        if let Some(bad) = redirects.iter().find(|uri| !allowed(uri)) {
            return Err(Refusal::new(
                "invalid_redirect_uri",
                format!("'{bad}' is not allowed: use https, or http on a loopback address."),
            ));
        }
        let client = Self { name, redirects };
        let encoded = serde_json::to_vec(&client).map_err(|_| invalid("Unreadable metadata."))?;
        Ok((format!("{CLIENT_PREFIX}{}", encode(&encoded)), client))
    }

    /// The client of a client id, `None` for an id this server never issued.
    pub fn read(id: &str) -> Option<Self> {
        let bytes = decode(id.strip_prefix(CLIENT_PREFIX)?)?;
        let client: Self = serde_json::from_slice(&bytes).ok()?;
        let fits = !client.redirects.is_empty()
            && client.redirects.len() <= REDIRECTS
            && client.redirects.iter().all(|uri| allowed(uri))
            && client.name.len() <= NAME_LENGTH
            && client
                .name
                .chars()
                .all(|character| character.is_ascii_graphic() || character == ' ');
        fits.then_some(client)
    }

    /// True when `uri` is one of the client's redirect URIs. A loopback `http` URI matches on
    /// any port, as native apps pick a free one (RFC 8252, 7.3).
    pub fn redirects_to(&self, uri: &str) -> bool {
        let Ok(asked) = Url::parse(uri) else {
            return false;
        };
        self.redirects.iter().any(|registered| {
            if registered == uri {
                return true;
            }
            let Ok(mut registered) = Url::parse(registered) else {
                return false;
            };
            let mut asked = asked.clone();
            if registered.scheme() != "http" || !loopback(&registered) {
                return false;
            }
            let _ = registered.set_port(None);
            let _ = asked.set_port(None);
            registered == asked
        })
    }
}

/// A redirect URI a client may register: `https`, or `http` to a loopback address, at most 512
/// characters, without a fragment or credentials.
fn allowed(uri: &str) -> bool {
    let Ok(url) = Url::parse(uri) else {
        return false;
    };
    uri.len() <= REDIRECT_LENGTH
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && match url.scheme() {
            "https" => url.host().is_some(),
            "http" => loopback(&url),
            _ => false,
        }
}

fn loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(name)) => name == "localhost",
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

/// Only verified metadata survives a tool call. No grant holds keys or records.
#[derive(Default)]
pub struct Vault {
    pub memory: Memory,
    pub bindings: Bindings,
}

impl fmt::Debug for Vault {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Vault")
            .field("bindings", &self.bindings)
            .finish_non_exhaustive()
    }
}

/// A signed-in connection, scoped to the vault key id seen at sign-in.
pub struct Grant {
    /// The rsauth session the sign-in opened; revoking it ends the grant.
    pub session: Zeroizing<String>,
    pub kid: String,
    pub access: Access,
    pub client: String,
    /// The account's id: grants per account are bounded.
    pub account: String,
    pub vault: tokio::sync::Mutex<Vault>,
}

impl fmt::Debug for Grant {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Grant")
            .field("access", &self.access)
            .finish_non_exhaustive()
    }
}

/// What the authorize page hands over once the person signed in.
pub struct Approval {
    pub client: String,
    pub redirect: String,
    pub challenge: String,
    pub grant: Grant,
}

impl fmt::Debug for Approval {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Approval")
            .field("grant", &self.grant)
            .finish_non_exhaustive()
    }
}

/// Tokens of a successful exchange or refresh.
pub struct Tokens {
    pub access: String,
    pub refresh: String,
}

impl fmt::Debug for Tokens {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Tokens").finish_non_exhaustive()
    }
}

impl Tokens {
    pub fn body(&self) -> Value {
        json!({
            "access_token": self.access,
            "token_type": "Bearer",
            "expires_in": ACCESS_LIFETIME.as_secs(),
            "refresh_token": self.refresh,
        })
    }
}

type Hash = [u8; 32];

struct Entry {
    grant: Arc<Grant>,
    used: Instant,
    spent: Vec<Hash>,
}

impl Entry {
    fn idle(&self, now: Instant) -> bool {
        now.duration_since(self.used) >= IDLE
    }
}

struct Pending {
    approval: Approval,
    expires: Instant,
}

#[derive(Default)]
struct State {
    codes: HashMap<Hash, Pending>,
    grants: HashMap<Hash, Entry>,
    /// Access token hash to grant id and expiry.
    access: HashMap<Hash, (Hash, Instant)>,
    /// Refresh token hash to grant id.
    refresh: HashMap<Hash, Hash>,
    /// Hashes of redeemed codes and rotated refresh tokens, only for live grants.
    spent: HashMap<Hash, Hash>,
}

impl State {
    fn room(&self) -> bool {
        self.grants.len() + self.codes.len() < GRANTS && self.codes.len() < CODES
    }

    /// Check only the presented grant on the request path, even between sweeps.
    fn live(&mut self, id: &Hash, now: Instant) -> Result<&mut Entry, Vec<Zeroizing<String>>> {
        if self.grants.get(id).is_some_and(|entry| entry.idle(now)) {
            return Err(self
                .end(id)
                .map(|grant| grant.session.clone())
                .into_iter()
                .collect());
        }
        self.grants.get_mut(id).ok_or_else(Vec::new)
    }

    /// Removes a grant and every token of it.
    fn end(&mut self, id: &Hash) -> Option<Arc<Grant>> {
        self.access.retain(|_, (grant, _)| grant != id);
        self.refresh.retain(|_, grant| grant != id);
        let entry = self.grants.remove(id)?;
        for spent in entry.spent {
            self.spent.remove(&spent);
        }
        Some(entry.grant)
    }

    fn reject_spent(&mut self, digest: &Hash) -> Vec<Zeroizing<String>> {
        let Some(id) = self.spent.get(digest).copied() else {
            return Vec::new();
        };
        tracing::info!("mcp.oauth.grant-ended.credential-reused");
        self.end(&id)
            .map(|grant| grant.session.clone())
            .into_iter()
            .collect()
    }

    /// Drops expired codes and tokens and idle grants; returns their sessions to sign out.
    fn sweep(&mut self, now: Instant) -> Vec<Zeroizing<String>> {
        let expired: Vec<Hash> = self
            .codes
            .iter()
            .filter(|(_, pending)| pending.expires <= now)
            .map(|(code, _)| *code)
            .collect();
        let mut sessions: Vec<Zeroizing<String>> = expired
            .iter()
            .filter_map(|code| self.codes.remove(code))
            .map(|pending| pending.approval.grant.session)
            .collect();
        self.access.retain(|_, (_, expires)| *expires > now);
        let idle: Vec<Hash> = self
            .grants
            .iter()
            .filter(|(_, entry)| entry.idle(now))
            .map(|(id, _)| *id)
            .collect();
        sessions.extend(
            idle.iter()
                .filter_map(|id| self.end(id))
                .map(|grant| grant.session.clone()),
        );
        sessions
    }

    /// Ends the oldest grants of `account` until one more fits; returns their sessions.
    fn trim(&mut self, account: &str) -> Vec<Zeroizing<String>> {
        let mut mine: Vec<(Instant, Hash)> = self
            .grants
            .iter()
            .filter(|(_, entry)| entry.grant.account == account)
            .map(|(id, entry)| (entry.used, *id))
            .collect();
        mine.sort();
        let over = (mine.len() + 1).saturating_sub(PER_ACCOUNT);
        mine.iter()
            .take(over)
            .filter_map(|(_, id)| self.end(id))
            .map(|grant| grant.session.clone())
            .collect()
    }
}

/// The authorization server's memory.
#[derive(Default)]
pub struct Authority {
    state: Mutex<State>,
}

impl fmt::Debug for Authority {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Authority").finish_non_exhaustive()
    }
}

impl Authority {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Return sessions to sign out even when no requests arrive.
    pub fn sweep(&self) -> Vec<Zeroizing<String>> {
        self.lock().sweep(Instant::now())
    }

    /// Check capacity before starting a password sign-in.
    pub fn room(&self) -> (bool, Vec<Zeroizing<String>>) {
        let mut state = self.lock();
        let ended = state.sweep(Instant::now());
        (state.room(), ended)
    }

    /// Check capacity again for every sign-in method. Return expired sessions separately
    /// so the caller can sign them out even if this approval is refused.
    pub fn approve(
        &self,
        approval: Approval,
    ) -> (Result<String, Zeroizing<String>>, Vec<Zeroizing<String>>) {
        let mut state = self.lock();
        let now = Instant::now();
        let ended = state.sweep(now);
        let waiting = state
            .codes
            .values()
            .filter(|pending| pending.approval.grant.account == approval.grant.account)
            .count();
        if !state.room() || waiting >= PER_ACCOUNT {
            return (Err(approval.grant.session), ended);
        }
        let code = token();
        state.codes.insert(
            hash(&code),
            Pending {
                approval,
                expires: now + CODE_LIFETIME,
            },
        );
        (Ok(code), ended)
    }

    /// Exchanges an authorization code (single use) with the PKCE `verifier`. A code that fails
    /// any check is used up. Either way the sessions to sign out come back: the refused code's,
    /// or those of the account's oldest grants past [`PER_ACCOUNT`].
    pub fn exchange(
        &self,
        code: &str,
        client: &str,
        redirect: &str,
        verifier: &str,
    ) -> (Result<Tokens, Refusal>, Vec<Zeroizing<String>>) {
        let mut state = self.lock();
        let digest = hash(code);
        let Some(pending) = state.codes.remove(&digest) else {
            return (
                Err(invalid_grant("The authorization code is unknown or used.")),
                state.reject_spent(&digest),
            );
        };
        let approval = pending.approval;
        let refusal = if pending.expires <= Instant::now() {
            Some("The authorization code expired.")
        } else if approval.client != client {
            Some("The authorization code belongs to another client.")
        } else if approval.redirect != redirect {
            Some("The redirect URI does not match the authorization request.")
        } else if !pkce(verifier, &approval.challenge) {
            Some("The code verifier does not match the code challenge.")
        } else {
            None
        };
        if let Some(message) = refusal {
            return (Err(invalid_grant(message)), vec![approval.grant.session]);
        }
        let ended = state.trim(&approval.grant.account);
        let id = hash(&token());
        state.spent.insert(digest, id);
        state.grants.insert(
            id,
            Entry {
                grant: Arc::new(approval.grant),
                used: Instant::now(),
                spent: vec![digest],
            },
        );
        (Ok(issue(&mut state, id)), ended)
    }

    /// The grant of a refresh token, or any ended sessions to sign out before [`Self::refresh`].
    pub fn holder(&self, refresh: &str) -> Result<(Hash, Arc<Grant>), Vec<Zeroizing<String>>> {
        let mut state = self.lock();
        let digest = hash(refresh);
        let Some(id) = state.refresh.get(&digest).copied() else {
            return Err(state.reject_spent(&digest));
        };
        let entry = state.live(&id, Instant::now())?;
        Ok((id, Arc::clone(&entry.grant)))
    }

    /// Check again under the rotation lock after the asynchronous session check. A parallel
    /// rotation that already used this credential must retire the same family.
    pub fn refresh(
        &self,
        refresh: &str,
        client: &str,
    ) -> (Result<Tokens, Refusal>, Vec<Zeroizing<String>>) {
        let mut state = self.lock();
        let digest = hash(refresh);
        let unknown = || Err(invalid_grant("The refresh token is unknown or used."));
        let Some(id) = state.refresh.get(&digest).copied() else {
            return (unknown(), state.reject_spent(&digest));
        };
        let now = Instant::now();
        let entry = match state.live(&id, now) {
            Ok(entry) => entry,
            Err(ended) => return (unknown(), ended),
        };
        if entry.grant.client != client {
            return (
                Err(invalid_grant(
                    "The refresh token belongs to another client.",
                )),
                Vec::new(),
            );
        }
        if entry.spent.len() > MAX_ROTATIONS {
            let ended = state
                .end(&id)
                .map(|grant| grant.session.clone())
                .into_iter()
                .collect();
            return (Err(invalid_grant("Sign in again to continue.")), ended);
        }
        entry.used = now;
        entry.spent.push(digest);
        state.spent.insert(digest, id);
        state.refresh.remove(&digest);
        (Ok(issue(&mut state, id)), Vec::new())
    }

    /// The grant of an access token, with its id.
    pub fn grant(&self, access: &str) -> Result<(Hash, Arc<Grant>), Vec<Zeroizing<String>>> {
        let mut state = self.lock();
        let now = Instant::now();
        let (id, expires) = *state.access.get(&hash(access)).ok_or_else(Vec::new)?;
        let entry = state.live(&id, now)?;
        if expires <= now {
            return Err(Vec::new());
        }
        entry.used = now;
        Ok((id, Arc::clone(&entry.grant)))
    }

    /// Ends a grant: its tokens stop working at once.
    pub fn end(&self, id: &Hash) -> Option<Arc<Grant>> {
        self.lock().end(id)
    }

    /// The number of grants, for tests and logs.
    pub fn grants(&self) -> usize {
        self.lock().grants.len()
    }
}

/// New tokens for grant `id`; its earlier access tokens stop working, so a grant holds one.
fn issue(state: &mut State, id: Hash) -> Tokens {
    state.access.retain(|_, (grant, _)| *grant != id);
    let tokens = Tokens {
        access: token(),
        refresh: token(),
    };
    state
        .access
        .insert(hash(&tokens.access), (id, Instant::now() + ACCESS_LIFETIME));
    state.refresh.insert(hash(&tokens.refresh), id);
    tokens
}

fn invalid_grant(message: &str) -> Refusal {
    Refusal::new("invalid_grant", message)
}

/// True when the S256 `challenge` is the hash of `verifier` (RFC 7636), which must be 43 to 128
/// unreserved characters.
pub fn pkce(verifier: &str, challenge: &str) -> bool {
    let shaped = (43..=128).contains(&verifier.len())
        && verifier
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._~".contains(&byte));
    shaped && encode(&Sha256::digest(verifier.as_bytes())) == challenge
}

/// A new random token: 32 bytes, base64url.
pub fn token() -> String {
    let mut bytes = Zeroizing::new([0u8; 32]);
    getrandom::fill(bytes.as_mut_slice()).expect("the platform has a secure random generator");
    encode(bytes.as_slice())
}

fn hash(token: &str) -> Hash {
    Sha256::digest(token.as_bytes()).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(client: &str) -> Grant {
        Grant {
            session: Zeroizing::new("session".into()),
            kid: String::new(),
            access: Access::Full,
            client: client.to_owned(),
            account: "alice".to_owned(),
            vault: tokio::sync::Mutex::default(),
        }
    }

    const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

    fn approve(authority: &Authority, client: &str) -> String {
        let approval = Approval {
            client: client.to_owned(),
            redirect: "https://client.example/callback".into(),
            challenge: CHALLENGE.into(),
            grant: grant(client),
        };
        authority.approve(approval).0.expect("room")
    }

    #[test]
    fn pkce_follows_rfc_7636() {
        assert!(pkce(VERIFIER, CHALLENGE));
        assert!(!pkce("short", CHALLENGE));
        assert!(!pkce(&VERIFIER.replace('d', "e"), CHALLENGE));
    }

    #[test]
    fn registrations_round_trip_and_check_redirects() {
        let request = json!({
            "client_name": "Claude",
            "redirect_uris": ["https://claude.example/callback", "http://127.0.0.1/cb"],
        });
        let (id, client) = Client::register(&request).expect("registered");
        assert_eq!(Client::read(&id), Some(client.clone()));
        assert!(client.redirects_to("https://claude.example/callback"));
        assert!(client.redirects_to("http://127.0.0.1:53111/cb"));
        assert!(!client.redirects_to("https://claude.example/other"));
        assert!(!client.redirects_to("https://evil.example/callback"));
        assert_eq!(Client::read("tmc1.junk"), None);
        assert_eq!(Client::read("other"), None);
        for bad in [
            json!({ "redirect_uris": ["http://evil.example/cb"] }),
            json!({ "redirect_uris": ["javascript:alert(1)"] }),
            json!({ "redirect_uris": ["https://a.example/cb#frag"] }),
            json!({ "redirect_uris": [] }),
            json!({ "redirect_uris": ["https://a.example/cb"], "token_endpoint_auth_method": "client_secret_basic" }),
        ] {
            assert!(Client::register(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_code_is_single_use_and_checks_pkce_client_and_redirect() {
        let authority = Authority::default();
        let redirect = "https://client.example/callback";
        let code = approve(&authority, "a");
        assert!(
            authority
                .exchange(&code, "b", redirect, VERIFIER)
                .0
                .is_err()
        );
        assert!(
            authority
                .exchange(&code, "a", redirect, VERIFIER)
                .0
                .is_err()
        );

        let code = approve(&authority, "a");
        let (refused, sessions) =
            authority.exchange(&code, "a", redirect, &VERIFIER.replace('d', "e"));
        assert_eq!(
            refused.err().map(|refusal| refusal.code),
            Some("invalid_grant")
        );
        assert_eq!(sessions.len(), 1, "the session is handed back to sign out");

        let code = approve(&authority, "a");
        let tokens = authority
            .exchange(&code, "a", redirect, VERIFIER)
            .0
            .expect("tokens");
        let (id, _) = authority.grant(&tokens.access).expect("grant");
        assert!(authority.grant(&tokens.refresh).is_err());

        // Refresh rotates: the old refresh and access tokens are spent, the grant stays.
        assert!(authority.refresh(&tokens.refresh, "b").0.is_err());
        assert!(authority.holder(&tokens.refresh).is_ok());
        let fresh = authority
            .refresh(&tokens.refresh, "a")
            .0
            .expect("refreshed");

        assert!(authority.grant(&tokens.access).is_err());
        assert!(authority.grant(&fresh.access).is_ok());

        // The existing one-use check also retires the grant and returns its session.
        let (refusal, ended) = authority.refresh(&tokens.refresh, "a");
        assert!(refusal.is_err());
        assert_eq!(ended.len(), 1);
        assert!(authority.end(&id).is_none());
        assert!(authority.grant(&fresh.access).is_err());
        assert!(authority.refresh(&fresh.refresh, "a").0.is_err());
        assert_eq!(authority.grants(), 0);
    }

    #[test]
    fn one_account_holds_a_bounded_number_of_grants() {
        let authority = Authority::default();
        let redirect = "https://client.example/callback";
        let mut first = None;
        let mut ended = 0;
        for _ in 0..PER_ACCOUNT + 3 {
            let code = approve(&authority, "a");
            let (tokens, sessions) = authority.exchange(&code, "a", redirect, VERIFIER);
            first.get_or_insert(tokens.expect("tokens").access);
            ended += sessions.len();
        }
        assert_eq!(authority.grants(), PER_ACCOUNT);
        assert_eq!(
            ended, 3,
            "the oldest grants end and their sessions sign out"
        );
        assert!(authority.grant(&first.expect("first")).is_err());
    }
}

#[cfg(test)]
#[path = "../tests/hosted/grants.rs"]
pub(crate) mod grant_tests;
