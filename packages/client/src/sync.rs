//! Running a tool as a sync client (`docs/mcp.md`): pull the account's records through
//! `POST /api/v1/sync`, run the tool from `taskies-tools` on them, and push its writes back the
//! same way, so every change gets a `seq` and reaches the devices like any other edit.
//!
//! Every app that runs the tools away from the web app uses it. None reads the database or the
//! API's services.

use http::Method;
use rsauth::vault::{Header, Keys, RetiredKey, Standing};
use serde_json::{Value, json};
use taskies_tools::rpc::{Call, Outcome};

use crate::api::Api;
use crate::error::{BridgeError, BridgeResult};
use crate::lists;
use crate::records::{BATCH, Cache, brief};

/// The most pull rounds in one go: a million records at 1,000 a page.
const ROUNDS: usize = 1_000;

/// The account's vault, `None` when the account has none. An expired session is
/// [`BridgeError::Expired`].
pub async fn vault(server: &impl Api, token: &str) -> BridgeResult<Option<Header>> {
    let answer = server
        .send(Method::GET, "api/auth/vault", Some(token), None)
        .await?;
    if answer.status == 404 {
        return Ok(None);
    }
    if !answer.ok() {
        return Err(answer.error());
    }
    serde_json::from_value(answer.body["data"].clone())
        .map(Some)
        .map_err(|_| BridgeError::Tampered)
}

/// The keys the account replaced or gave up.
pub async fn retired(server: &impl Api, token: &str) -> BridgeResult<Vec<RetiredKey>> {
    let answer = server
        .send(Method::GET, "api/auth/vault/retired", Some(token), None)
        .await?;
    if !answer.ok() {
        return Err(answer.error());
    }
    serde_json::from_value(answer.body["items"].clone()).map_err(|_| BridgeError::Tampered)
}

/// What the account's vault means to a device that holds `held` and saw epoch `seen` (rsauth's
/// `standing`). Only a device that held the key can prove its end: `VaultError::Unproven`
/// comes back as [`BridgeError::KeyChanged`]. No client of this crate turns encryption off, so a
/// signed end is [`Standing::Ended`].
pub async fn standing(
    server: &impl Api,
    token: &str,
    held: Option<&Keys>,
    seen: i64,
    header: Option<&Header>,
) -> BridgeResult<Standing> {
    let current = |keys: &Keys| header.is_some_and(|header| header.kid == keys.kid().to_string());
    let retired = match held {
        Some(keys) if !current(keys) => retired(server, token).await?,
        _ => Vec::new(),
    };
    Ok(rsauth::vault::standing(
        held, seen, header, &retired, false,
    )?)
}

/// A cache under the account's current key, which also opens what earlier keys sealed.
pub async fn sealed(server: &impl Api, token: &str, keys: Keys) -> BridgeResult<Cache> {
    let older = taskies_crypto::older(&keys, &retired(server, token).await?);
    Ok(Cache::sealed(keys, older))
}

/// Runs `call` on the cached records after pulling what is new, and pushes its writes. The
/// caller checks the vault first: the cache's key decides whether writes are sealed.
pub async fn run(
    server: &impl Api,
    token: &str,
    cache: &mut Cache,
    call: &Call,
) -> BridgeResult<Outcome> {
    pull(server, token, cache).await?;
    lists::open(server, token, cache, cache.wanted()).await?;
    let skipped = cache.take_skipped() + cache.waiting();
    let records = cache.records();
    let now = server.now();
    let mut ids = || id(server);
    let result =
        taskies_tools::call_synced(&records, &call.name, call.arguments.clone(), now, &mut ids);
    let Ok(Some((mut output, puts))) = result else {
        return Ok(Outcome::from(
            result.map(|done| done.map(|(output, _)| output)),
        ));
    };
    let mut refused = Vec::new();
    // A key that was replaced since would be refused.
    lists::open(server, token, cache, cache.written(&puts)).await?;
    for chunk in puts.chunks(BATCH) {
        let mut random = |bytes: &mut [u8]| server.fill(bytes);
        let changes = cache.changes(chunk, &mut random)?;
        let body = json!({ "cursor": cache.cursor, "push": changes });
        let answer = exchange(server, token, &body).await?;
        let pushed = cache.settle(chunk, &answer)?;
        refused.extend(pushed.refused);
        if pushed.more {
            pull(server, token, cache).await?;
        }
    }
    if !refused.is_empty() {
        output.text.push_str(&format!(
            "\n\nNot saved, because the server refused them (another device may have changed them first; read them again): {}",
            refused.join("; ")
        ));
    }
    if skipped > 0 {
        output.text.push_str(&format!(
            "\n\n{skipped} record(s) could not be read and were left out."
        ));
    }
    Ok(Outcome::Done(output))
}

/// A new record's id: a random UUID.
fn id(server: &impl Api) -> String {
    let mut bytes = [0; 16];
    server.fill(&mut bytes);
    uuid::Builder::from_random_bytes(bytes)
        .into_uuid()
        .to_string()
}

/// Pulls every record newer than the cache's cursor.
async fn pull(server: &impl Api, token: &str, cache: &mut Cache) -> BridgeResult<()> {
    for _ in 0..ROUNDS {
        let before = cache.cursor;
        let answer = exchange(server, token, &json!({ "cursor": before })).await?;
        if !cache.pull(&answer)? {
            return Ok(());
        }
        if cache.cursor <= before {
            return Err(BridgeError::Refused(
                "the server's cursor did not move".into(),
            ));
        }
    }
    Err(BridgeError::Refused(
        "the server sent too many pages".into(),
    ))
}

/// One `POST /api/v1/sync`. Server text reaches the model only as one short line, so an
/// untrusted server cannot instruct the model that reads the tasks.
async fn exchange(server: &impl Api, token: &str, body: &Value) -> BridgeResult<Value> {
    let answer = server
        .send(Method::POST, "api/v1/sync", Some(token), Some(body))
        .await?;
    if !answer.ok() {
        return Err(match answer.error() {
            BridgeError::Server { status, message } => BridgeError::Server {
                status,
                message: brief(&message),
            },
            other => other,
        });
    }
    Ok(answer.body)
}
