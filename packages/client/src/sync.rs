//! Running a tool as a sync client (`docs/mcp.md`): pull the account's records through
//! `POST /api/v1/sync`, run the tool from `taskies-tools` on them, and push its writes back the
//! same way, so every change gets a `seq` and reaches the devices like any other edit.
//!
//! Every app that runs the tools away from the web app uses it. None reads the database or the
//! API's services.

use std::collections::{BTreeMap, BTreeSet};

use http::Method;
use rsauth::RETIRED_KEYS_PAGE;
use rsauth::vault::{
    Access, DeviceKey, Header, Identity, Keys, Memory, RetiredKey, Standing, standing,
};
use serde_json::{Value, json};
use taskies_domain::sync::PUSH_BODY_LIMIT;
use taskies_tools::Put;
use taskies_tools::rpc::{Call, Outcome};

use crate::api::Api;
use crate::error::{BridgeError, BridgeResult};
use crate::records::{BATCH, Cache, Pushed, brief};

/// The most pull rounds in one go: a million records at 1,000 a page.
const ROUNDS: usize = 1_000;

/// The account's vault, `None` when the account has none. An expired session is
/// [`BridgeError::Expired`].
pub async fn vault(server: &impl Api, token: &str) -> BridgeResult<Option<Header>> {
    let answer = server
        .send(Method::GET, "api/auth/vault", Some(token), None)
        .await?;
    if answer.status == 404 && answer.code() == Some("VAULT_MISSING") {
        return Ok(None);
    }
    if !answer.ok() {
        return Err(answer.error());
    }
    serde_json::from_value(answer.body["data"].clone())
        .map(Some)
        .map_err(|_| BridgeError::Tampered)
}

/// Set up the first key and sharing identity at sign-in. Ordinary tool calls never
/// create vaults. A device that remembers an absent vault must handle the reset first.
pub async fn setup(server: &impl Api, token: &str, memory: &Memory) -> BridgeResult<()> {
    if vault(server, token).await?.is_some() {
        return Ok(());
    }
    if memory.access().is_some() {
        return Err(BridgeError::StartedOver);
    }
    let get = async |path: &str| {
        let answer = server.send(Method::GET, path, Some(token), None).await?;
        if !answer.ok() {
            return Err(answer.error());
        }
        Ok(answer.body)
    };
    let me = get("api/auth/me").await?;
    let account = me["data"]["id"].as_str().ok_or(BridgeError::Tampered)?;
    let public = get("api/auth/vault/server").await?;
    let public = public["data"]["publicKey"]
        .as_str()
        .ok_or(BridgeError::Tampered)?;
    let next = get("api/auth/vault/next").await?;
    let epoch = next["data"]["epoch"]
        .as_i64()
        .ok_or(BridgeError::Tampered)?;
    if epoch == 1 {
        let setup = get("api/auth/setup").await?;
        if setup["data"]["endToEndByDefault"]
            .as_bool()
            .ok_or(BridgeError::Tampered)?
        {
            return Err(BridgeError::Refused(
                "Save the account's recovery key in Taskies before signing in here.".into(),
            ));
        }
    }
    let body = {
        let mut random = |bytes: &mut [u8]| server.fill(bytes);
        let keys = Keys::generate(&mut random);
        let identity = Identity::generate(&mut random, account)?;
        let request = keys.create(
            &mut random,
            &identity,
            Vec::new(),
            Some(public),
            epoch.max(1),
        )?;
        serde_json::to_value(request).map_err(|error| BridgeError::Internal(error.to_string()))?
    };
    let answer = server
        .send(Method::POST, "api/auth/vault", Some(token), Some(&body))
        .await?;
    // Two devices may sign in together. Both read back and follow the winning vault.
    if answer.ok() || (answer.status == 409 && answer.code() == Some("VAULT_EXISTS")) {
        Ok(())
    } else {
        Err(answer.error())
    }
}

/// The keys the account replaced or gave up.
pub async fn retired(server: &impl Api, token: &str) -> BridgeResult<Vec<RetiredKey>> {
    let mut keys = Vec::new();
    let mut last_epoch = 0;
    loop {
        let path = if last_epoch == 0 {
            "api/auth/vault/retired".to_owned()
        } else {
            format!("api/auth/vault/retired?after={last_epoch}")
        };
        let answer = server.send(Method::GET, &path, Some(token), None).await?;
        if !answer.ok() {
            return Err(answer.error());
        }
        let page: Vec<RetiredKey> = serde_json::from_value(answer.body["items"].clone())
            .map_err(|_| BridgeError::Tampered)?;
        for key in &page {
            if key.epoch <= last_epoch {
                return Err(BridgeError::Tampered);
            }
            last_epoch = key.epoch;
        }
        let count = page.len();
        keys.extend(page);
        if count < RETIRED_KEYS_PAGE as usize {
            return Ok(keys);
        }
    }
}

/// The account's key as far as a device can have it without asking the person: the one it holds,
/// or, while the account lets the server open it, the server's copy. Returns the key and what to
/// remember of the vault. [`BridgeError::Locked`] when the person has to unlock,
/// [`BridgeError::KeyChanged`] when the held key is no longer the account's and only the person
/// can give the new one.
pub async fn follow(
    server: &impl Api,
    token: &str,
    held: Option<Keys>,
    memory: &Memory,
) -> BridgeResult<(Keys, Memory)> {
    let header = vault(server, token).await?;
    let retired = retired(server, token).await?;
    match standing(held.as_ref(), memory, header.as_ref(), &retired)? {
        Standing::Create => Err(BridgeError::NotSetUp),
        Standing::Ready(memory) => Ok((held.ok_or(BridgeError::Locked)?, memory)),
        Standing::AskServer => {
            let header = header.ok_or(BridgeError::Tampered)?;
            let keys = from_server(server, token, memory, &header).await?;
            match standing(Some(&keys), memory, Some(&header), &retired)? {
                Standing::Ready(memory) => Ok((keys, memory)),
                _ => Err(BridgeError::Tampered),
            }
        }
        Standing::Locked if held.is_some() => Err(BridgeError::KeyChanged),
        Standing::Locked => Err(BridgeError::Locked),
    }
}

/// The server's copy of the data key, sealed to a key made for this one request.
async fn from_server(
    server: &impl Api,
    token: &str,
    memory: &Memory,
    header: &Header,
) -> BridgeResult<Keys> {
    let mut random = |bytes: &mut [u8]| server.fill(bytes);
    let device = DeviceKey::generate(&mut random);
    let body = json!({ "deviceKey": device.public() });
    let answer = server
        .send(
            Method::POST,
            "api/auth/vault/open",
            Some(token),
            Some(&body),
        )
        .await?;
    if !answer.ok() {
        return Err(match answer.code() {
            Some("VAULT_CLOSED") => BridgeError::Locked,
            Some("SERVER_KEY_LOST") => BridgeError::Refused(
                "The server lost its copy of the key. Open Taskies on an unlocked device to restore it.".into()
            ),
            _ => answer.error(),
        });
    }
    let sealed = answer.body["data"]["sealed"]
        .as_str()
        .ok_or(BridgeError::Tampered)?;
    let me = server
        .send(Method::GET, "api/auth/me", Some(token), None)
        .await?;
    if !me.ok() {
        return Err(me.error());
    }
    let account = me.body["data"]["id"]
        .as_str()
        .ok_or(BridgeError::Tampered)?;
    Ok(device.open(memory, header, account, sealed)?)
}

/// A cache under the account's current key, which also opens what earlier keys sealed.
pub async fn sealed(
    server: &impl Api,
    token: &str,
    keys: Keys,
    memory: &Memory,
) -> BridgeResult<Cache> {
    let older = taskies_crypto::older(&keys, &retired(server, token).await?);
    let access = memory.access().unwrap_or(Access::EndToEnd);
    Ok(Cache::sealed(keys, older, access))
}

/// Runs `call` on the cached records after pulling what is new, and pushes its writes. The
/// caller checks the vault first so every write uses the current key.
pub async fn run(
    server: &impl Api,
    token: &str,
    cache: &mut Cache,
    call: &Call,
) -> BridgeResult<Outcome> {
    cache.read_keys(server, token).await?;
    let before = cache.before_records();
    pull(server, token, cache).await?;
    if cache.waiting() > 0 {
        cache.read_keys(server, token).await?;
        cache.retry();
    }
    cache.after_records(&before);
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
    cache.prepare_keys(server, token, &puts).await?;
    let refused = push(server, token, cache, &puts).await?;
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

async fn push(
    server: &impl Api,
    token: &str,
    cache: &mut Cache,
    puts: &[Put],
) -> BridgeResult<Vec<String>> {
    let envelope_bytes = json!({ "cursor": i64::MIN, "push": [] }).to_string().len();
    let mut refused = Vec::new();
    let mut wrote = false;
    for chunk in puts.chunks(BATCH) {
        let changes = cache
            .changes(chunk, &mut |bytes: &mut [u8]| server.fill(bytes))
            .map_err(|error| partial_write(wrote, error))?;
        let mut pending = changes.into_iter().peekable();
        let mut start = 0;
        while pending.peek().is_some() {
            let mut size = envelope_bytes;
            let mut batch = Vec::new();
            while let Some(change) = pending.peek() {
                let next_size = change.to_string().len() + 1;
                if next_size + envelope_bytes > PUSH_BODY_LIMIT {
                    return Err(partial_write(
                        wrote,
                        BridgeError::Refused("A change is too large to sync.".into()),
                    ));
                }
                if size + next_size > PUSH_BODY_LIMIT {
                    break;
                }
                size += next_size;
                batch.push(pending.next().expect("peeked record"));
            }
            let end = start + batch.len();
            let body = json!({ "cursor": cache.cursor, "push": batch });
            let result = push_batch(server, token, cache, &chunk[start..end], &body)
                .await
                .map_err(|error| partial_write(wrote, error))?;
            wrote |= result.refused.len() < end - start;
            refused.extend(result.refused);
            if result.more {
                pull(server, token, cache)
                    .await
                    .map_err(|error| partial_write(wrote, error))?;
            }
            start = end;
        }
    }
    Ok(refused)
}

fn partial_write(wrote: bool, error: BridgeError) -> BridgeError {
    if wrote {
        BridgeError::WriteUnconfirmed
    } else {
        error
    }
}

async fn push_batch(
    server: &impl Api,
    token: &str,
    cache: &mut Cache,
    puts: &[Put],
    body: &Value,
) -> BridgeResult<Pushed> {
    let changes = body["push"].as_array().expect("outgoing changes");
    match exchange(server, token, body).await {
        Ok(answer)
            if valid_pull_metadata(&answer, cache.cursor)
                && reports_each_change(changes, &answer) =>
        {
            cache
                .settle(puts, &answer)
                .map_err(|_| BridgeError::WriteUnconfirmed)
        }
        Ok(_)
        | Err(
            BridgeError::Network(_)
            | BridgeError::Refused(_)
            | BridgeError::Server {
                status: 408 | 500..=599,
                ..
            },
        ) => {
            confirm_write(server, token, cache, changes).await?;
            Ok(Pushed::default())
        }
        Err(error) => Err(error),
    }
}

fn valid_pull_metadata(answer: &Value, before: i64) -> bool {
    let Some(cursor) = answer["cursor"].as_i64() else {
        return false;
    };
    cursor >= before
        && answer
            .get("more")
            .is_none_or(|value| value.as_bool().is_some_and(|more| !more || cursor > before))
        && answer.get("pull").is_none_or(|rows| {
            rows.as_array().is_some_and(|rows| {
                rows.iter().all(|row| {
                    record_key(row).is_some()
                        && row["seq"].as_i64().is_some()
                        && row.get("data").is_some()
                })
            })
        })
}

fn record_key(value: &Value) -> Option<(&str, &str)> {
    Some((value["kind"].as_str()?, value["id"].as_str()?))
}

fn reports_each_change(changes: &[Value], answer: &Value) -> bool {
    let expected: BTreeSet<_> = changes.iter().filter_map(record_key).collect();
    let reported: BTreeSet<_> = answer["accepted"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["seq"].as_i64().is_some())
        .chain(answer["rejected"].as_array().into_iter().flatten())
        .filter_map(record_key)
        .collect();
    expected == reported
}

async fn confirm_write(
    server: &impl Api,
    token: &str,
    cache: &mut Cache,
    changes: &[Value],
) -> BridgeResult<()> {
    let since = cache.cursor;
    let mut unconfirmed = BTreeMap::<_, BTreeMap<_, _>>::new();
    for change in changes {
        if let Some((kind, id)) = record_key(change) {
            unconfirmed
                .entry(kind)
                .or_default()
                .insert(id, &change["data"]);
        }
    }
    pull_pages(server, token, cache, |page, before| {
        if !valid_pull_metadata(page, before) {
            return Err(BridgeError::WriteUnconfirmed);
        }
        for row in page["pull"].as_array().into_iter().flatten() {
            if let Some((kind, id)) = record_key(row)
                && let Some(sent) = unconfirmed.get_mut(kind)
                && row["seq"].as_i64().is_some_and(|seq| seq > since)
                // A concurrent edit can carry the same ID with different content.
                && sent
                    .get(id)
                    .copied()
                    .is_some_and(|data| row.get("data") == Some(data))
            {
                sent.remove(id);
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| BridgeError::WriteUnconfirmed)?;
    if unconfirmed.values().all(BTreeMap::is_empty) {
        Ok(())
    } else {
        Err(BridgeError::WriteUnconfirmed)
    }
}

#[cfg(test)]
#[path = "../tests/unit/push_batches.rs"]
mod tests;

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
    pull_pages(server, token, cache, |_, _| Ok(())).await
}

async fn pull_pages(
    server: &impl Api,
    token: &str,
    cache: &mut Cache,
    mut observe: impl FnMut(&Value, i64) -> BridgeResult<()>,
) -> BridgeResult<()> {
    for _ in 0..ROUNDS {
        let before = cache.cursor;
        let answer = exchange(server, token, &json!({ "cursor": before })).await?;
        observe(&answer, before)?;
        if !cache.pull(&answer)? {
            cache.retry();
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
