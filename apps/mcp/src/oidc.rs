//! OpenID Connect on the HTTP transport's sign-in page (`docs/mcp.md`, "OpenID Connect"): the
//! authorization code flow with PKCE (S256) at the provider the API names, as the same public
//! client the web app uses, and the exchange of the ID token for an rsauth session.
//!
//! The API checks the ID token (signature, issuer, audience, expiry, nonce); this side checks the
//! discovery document's issuer, the `state` and the `iss` of the answer. A sign-in under way lives
//! in memory under a random token that only the browser that started it holds as a cookie. That
//! binding matters: without it, someone could start a connection for their own AI client, send
//! another person the provider's address, and get that person's tasks.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use hyper::Method;
use rsauth::base64url::encode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use taskies_client::signin::{Session, bind_to_server};
use taskies_client::{Api, BridgeError, BridgeResult};
use url::{Host, Url};
use zeroize::Zeroizing;

use crate::client::Server;
use crate::oauth::token;

/// How long a person may take at the provider, and then to unlock the account.
const LIFETIME: Duration = Duration::from_secs(15 * 60);
/// The most sign-ins under way at a time; past it the oldest is dropped.
const FLOWS: usize = 1024;
/// The largest authorization request kept, in bytes of its values.
const REQUEST_LENGTH: usize = 8 * 1024;
/// Wrong passphrases or recovery keys before the sign-in ends.
pub const TRIES: u8 = 5;

/// The provider the API signs people in with.
#[derive(Clone, Debug, PartialEq)]
pub struct Provider {
    pub name: String,
    pub issuer: String,
    pub client_id: String,
}

/// The ways of signing in to the API that the page can offer.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Offer {
    pub password: bool,
    pub provider: Option<Provider>,
}

/// Asks the API which sign-in methods it accepts.
pub async fn offer(server: &Server) -> BridgeResult<Offer> {
    let answer = server
        .send(Method::GET, "api/auth/setup", None, None)
        .await?;
    if !answer.ok() {
        return Err(answer.error());
    }
    let data = &answer.body["data"];
    let on = |method: &str| {
        data["methods"]
            .as_array()
            .is_some_and(|methods| methods.iter().any(|name| name == method))
    };
    let text = |name: &str| data["oidc"][name].as_str().map(str::to_owned);
    let provider = match (text("name"), text("issuer"), text("clientId")) {
        (Some(name), Some(issuer), Some(client_id)) if on("oidc") => Some(Provider {
            name,
            issuer,
            client_id,
        }),
        _ => None,
    };
    Ok(Offer {
        password: on("password"),
        provider,
    })
}

/// What a trip to the provider needs when the person comes back.
pub struct Trip {
    provider: Provider,
    token_endpoint: Url,
    /// The provider promises the `iss` parameter (RFC 9207), so an answer without it is refused.
    issuer_promised: bool,
    redirect: String,
    state: String,
    /// The provider gets it bound to the server, and only the API gets it as it is.
    nonce: String,
    verifier: Zeroizing<String>,
}

/// Starts a sign-in at `provider` that comes back to `redirect`: reads the discovery document and
/// returns the address to send the browser to, with what [`redeem`] needs.
pub async fn start(
    server: &Server,
    provider: Provider,
    redirect: String,
) -> BridgeResult<(Url, Trip)> {
    let address = format!(
        "{}/.well-known/openid-configuration",
        provider.issuer.trim_end_matches('/')
    );
    let answer = server.fetch(&endpoint(&address)?, None).await?;
    if !answer.ok() || answer.body["issuer"].as_str() != Some(provider.issuer.as_str()) {
        return Err(BridgeError::Refused(format!(
            "the sign-in provider's discovery document cannot be used (status {})",
            answer.status
        )));
    }
    let read = |name: &str| endpoint(answer.body[name].as_str().unwrap_or_default());
    let mut url = read("authorization_endpoint")?;
    let trip = Trip {
        token_endpoint: read("token_endpoint")?,
        issuer_promised: answer.body["authorization_response_iss_parameter_supported"]
            == Value::Bool(true),
        redirect,
        state: token(),
        nonce: token(),
        verifier: Zeroizing::new(token()),
        provider,
    };
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &trip.provider.client_id)
        .append_pair("redirect_uri", &trip.redirect)
        .append_pair("scope", "openid profile email")
        .append_pair("state", &trip.state)
        .append_pair("nonce", &bind_to_server(server.origin(), &trip.nonce))
        .append_pair(
            "code_challenge",
            &encode(&Sha256::digest(trip.verifier.as_bytes())),
        )
        .append_pair("code_challenge_method", "S256");
    Ok((url, trip))
}

/// Finishes a trip with the query the provider sent back: checks it, redeems the code, and
/// exchanges the ID token for a session named after `agent`.
pub async fn redeem(
    server: &Server,
    trip: &Trip,
    params: &HashMap<String, String>,
    agent: &str,
) -> BridgeResult<Session> {
    let value = |name: &str| params.get(name).map(String::as_str);
    let issuer = value("iss");
    if value("state") != Some(trip.state.as_str())
        || issuer.is_some_and(|issuer| issuer != trip.provider.issuer)
        || (issuer.is_none() && trip.issuer_promised)
    {
        return Err(BridgeError::Usage(
            "The answer does not belong to this sign-in. Start again.".into(),
        ));
    }
    if let Some(error) = value("error") {
        tracing::info!(error = ?error, "mcp.oidc.provider-refused");
        return Err(BridgeError::Usage(format!(
            "Sign-in was cancelled or refused at {}.",
            trip.provider.name
        )));
    }
    let form = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("grant_type", "authorization_code")
        .append_pair("code", value("code").unwrap_or_default())
        .append_pair("redirect_uri", &trip.redirect)
        .append_pair("client_id", &trip.provider.client_id)
        .append_pair("code_verifier", &trip.verifier)
        .finish();
    let answer = server.fetch(&trip.token_endpoint, Some(form)).await?;
    let Some(id_token) = answer.body["id_token"].as_str().filter(|_| answer.ok()) else {
        return Err(BridgeError::Refused(format!(
            "the sign-in provider did not redeem the code (status {})",
            answer.status
        )));
    };
    let body = json!({ "idToken": id_token, "nonce": trip.nonce });
    let answer = server
        .send_as(
            Method::POST,
            "api/auth/oidc/session",
            None,
            Some(&body),
            agent,
        )
        .await?;
    if !answer.ok() {
        return Err(answer.error());
    }
    Session::read(&answer)
}

/// Reads an address of the provider: `https`, or `http` on this machine for development.
fn endpoint(address: &str) -> BridgeResult<Url> {
    let refused = || BridgeError::Refused("the sign-in provider's address cannot be used".into());
    let url = Url::parse(address).map_err(|_| refused())?;
    let loopback = match url.host() {
        Some(Host::Domain(name)) => name == "localhost",
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    };
    let scheme = url.scheme() == "https" || (url.scheme() == "http" && loopback);
    if scheme && url.fragment().is_none() {
        Ok(url)
    } else {
        Err(refused())
    }
}

/// Where a sign-in under way stands.
pub enum Stage {
    /// The person is at the provider.
    Away(Box<Trip>),
    /// Signed in, but the account is end-to-end encrypted and needs its passphrase.
    Locked { session: Session, tries: u8 },
}

/// A sign-in under way: the AI client's authorization request and where it stands.
pub struct Flow {
    pub request: HashMap<String, String>,
    pub stage: Stage,
}

impl Flow {
    /// The session to sign out when the flow is dropped.
    fn session(self) -> Option<Zeroizing<String>> {
        match self.stage {
            Stage::Away(_) => None,
            Stage::Locked { session, .. } => Some(session.token),
        }
    }
}

/// The sign-ins under way, by the hash of the browser's cookie.
#[derive(Default)]
pub struct Flows {
    flows: Mutex<HashMap<[u8; 32], (Flow, Instant)>>,
}

impl Flows {
    fn lock(&self) -> MutexGuard<'_, HashMap<[u8; 32], (Flow, Instant)>> {
        self.flows.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// True when `request` is small enough to keep.
    pub fn fits(request: &HashMap<String, String>) -> bool {
        request.values().map(String::len).sum::<usize>() <= REQUEST_LENGTH
    }

    /// Keeps a flow and returns the browser's cookie value, with the sessions of the flows that
    /// were dropped (too old, or the oldest of too many) for the caller to sign out.
    pub fn keep(&self, flow: Flow) -> (String, Vec<Zeroizing<String>>) {
        let mut flows = self.lock();
        let mut dropped = sweep(&mut flows);
        while flows.len() >= FLOWS {
            let oldest = flows
                .iter()
                .min_by_key(|(_, (_, since))| *since)
                .map(|(key, _)| *key);
            let Some((flow, _)) = oldest.and_then(|key| flows.remove(&key)) else {
                break;
            };
            dropped.extend(flow.session());
        }
        let cookie = token();
        flows.insert(key(&cookie), (flow, Instant::now()));
        (cookie, dropped)
    }

    /// Takes the flow of a browser's cookie out, so each step runs once.
    pub fn take(&self, cookie: &str) -> Option<Flow> {
        let (flow, since) = self.lock().remove(&key(cookie))?;
        // An expired one goes back for the sweep, which signs its session out.
        if since.elapsed() > LIFETIME {
            self.lock().insert(key(cookie), (flow, since));
            return None;
        }
        Some(flow)
    }

    /// Drops the flows that took too long and returns their sessions to sign out.
    pub fn sweep(&self) -> Vec<Zeroizing<String>> {
        sweep(&mut self.lock())
    }
}

fn sweep(flows: &mut HashMap<[u8; 32], (Flow, Instant)>) -> Vec<Zeroizing<String>> {
    flows
        .extract_if(|_, (_, since)| since.elapsed() > LIFETIME)
        .filter_map(|(_, (flow, _))| flow.session())
        .collect()
}

fn key(cookie: &str) -> [u8; 32] {
    Sha256::digest(cookie.as_bytes()).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn locked(name: &str) -> Flow {
        Flow {
            request: HashMap::new(),
            stage: Stage::Locked {
                session: Session {
                    token: Zeroizing::new(name.to_owned()),
                    account: name.to_owned(),
                    pending: false,
                },
                tries: 0,
            },
        }
    }

    #[test]
    fn a_flow_is_taken_once_by_its_cookie() {
        let flows = Flows::default();
        let (cookie, _) = flows.keep(locked("one"));
        assert!(flows.take("another").is_none());
        assert!(flows.take(&cookie).is_some());
        assert!(flows.take(&cookie).is_none());
    }

    #[test]
    fn the_oldest_flow_makes_room_and_hands_its_session_back() {
        let flows = Flows::default();
        let (first, _) = flows.keep(locked("first"));
        for _ in 1..FLOWS {
            assert!(flows.keep(locked("more")).1.is_empty());
        }
        let (_, dropped) = flows.keep(locked("last"));
        assert_eq!(dropped.len(), 1);
        assert_eq!(dropped[0].as_str(), "first");
        assert!(flows.take(&first).is_none());
    }

    #[test]
    fn provider_addresses_are_https_or_on_this_machine() {
        assert!(endpoint("https://auth.example.com/api/oidc/token").is_ok());
        assert!(endpoint("http://127.0.0.1:9091/token").is_ok());
        for bad in [
            "http://auth.example.com/token",
            "ftp://localhost/",
            "",
            "/token",
        ] {
            assert!(endpoint(bad).is_err(), "{bad}");
        }
    }
}
