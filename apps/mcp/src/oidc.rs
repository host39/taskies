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
use std::fmt;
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

/// How long a person may take at the provider.
const LIFETIME: Duration = Duration::from_secs(15 * 60);
/// The most sign-ins under way at a time; past it the oldest is dropped.
const FLOWS: usize = 1024;
/// The largest authorization request kept, in bytes of its values.
const REQUEST_LENGTH: usize = 8 * 1024;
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

impl fmt::Debug for Trip {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Trip")
            .field("issuer_promised", &self.issuer_promised)
            .finish_non_exhaustive()
    }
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
        .append_pair("nonce", &bind_to_server(server.origin(), &trip.nonce)?)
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

/// The AI client's authorization request while the browser is at the provider.
pub struct Flow {
    pub request: HashMap<String, String>,
    pub trip: Trip,
}

impl fmt::Debug for Flow {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Flow")
            .field("trip", &self.trip)
            .finish_non_exhaustive()
    }
}

/// The sign-ins under way, by the hash of the browser's cookie.
#[derive(Default)]
pub struct Flows {
    flows: Mutex<HashMap<[u8; 32], (Flow, Instant)>>,
}

impl fmt::Debug for Flows {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Flows").finish_non_exhaustive()
    }
}

impl Flows {
    fn lock(&self) -> MutexGuard<'_, HashMap<[u8; 32], (Flow, Instant)>> {
        self.flows.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// True when `request` is small enough to keep.
    pub fn fits(request: &HashMap<String, String>) -> bool {
        request.values().map(String::len).sum::<usize>() <= REQUEST_LENGTH
    }

    /// Keep a trip until the callback, bounded by age and number of pending requests.
    pub fn keep(&self, flow: Flow) -> String {
        let mut flows = self.lock();
        flows.retain(|_, (_, since)| since.elapsed() <= LIFETIME);
        if flows.len() >= FLOWS
            && let Some(oldest) = flows
                .iter()
                .min_by_key(|(_, (_, since))| *since)
                .map(|(key, _)| *key)
        {
            flows.remove(&oldest);
        }
        let cookie = token();
        flows.insert(key(&cookie), (flow, Instant::now()));
        cookie
    }

    /// Taking the trip consumes the browser cookie even when it expired.
    pub fn take(&self, cookie: &str) -> Option<Flow> {
        let (flow, since) = self.lock().remove(&key(cookie))?;
        (since.elapsed() <= LIFETIME).then_some(flow)
    }
}

fn key(cookie: &str) -> [u8; 32] {
    Sha256::digest(cookie.as_bytes()).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pending() -> Flow {
        Flow {
            request: HashMap::new(),
            trip: Trip {
                provider: Provider {
                    name: "Example".to_owned(),
                    issuer: "https://auth.example.com".to_owned(),
                    client_id: "taskies".to_owned(),
                },
                token_endpoint: endpoint("https://auth.example.com/token").expect("url"),
                issuer_promised: true,
                redirect: "https://mcp.example.com/callback".to_owned(),
                state: token(),
                nonce: token(),
                verifier: Zeroizing::new(token()),
            },
        }
    }

    #[test]
    fn a_flow_is_taken_once_by_its_cookie() {
        let flows = Flows::default();
        let cookie = flows.keep(pending());
        assert!(flows.take("another").is_none());
        assert!(flows.take(&cookie).is_some());
        assert!(flows.take(&cookie).is_none());
        let expired = flows.keep(pending());
        flows.lock().get_mut(&key(&expired)).expect("flow").1 -= LIFETIME;
        assert!(flows.take(&expired).is_none());
    }

    #[test]
    fn the_oldest_flow_makes_room_for_the_new_one() {
        let flows = Flows::default();
        let first = flows.keep(pending());
        flows.lock().get_mut(&key(&first)).expect("flow").1 -= Duration::from_secs(1);
        for _ in 1..FLOWS {
            flows.keep(pending());
        }
        let last = flows.keep(pending());
        assert_eq!(flows.lock().len(), FLOWS);
        assert!(flows.take(&first).is_none());
        assert!(flows.take(&last).is_some());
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
