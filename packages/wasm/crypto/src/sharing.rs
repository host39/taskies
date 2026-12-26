//! Bindings to sharing between encrypted accounts (rsauth ADR-024, `docs/e2ee.md`, "Shared
//! Lists"), through rsauth's client library, and to the two parts of a shared list's record.
//!
//! The account's sharing key crosses as the text `account.seed`, and what it knows about others
//! (`trust`) and an open group as JSON. All three are secrets: they stay in memory and go to the
//! server only sealed (`saveSharing`). Every function that changes `trust` returns the new one.

use rsauth::vault::{
    Access, Caller, Familiarity, Group, GroupChange, GroupExport, GroupState, Identity, PublicKey,
    Seat, Sharing, Trust,
};
use serde::Serialize;
use serde_json::Value;
use taskies_crypto::Part;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};
use zeroize::Zeroizing;

use crate::vault::{cached, epoch, keys};
use crate::{invalid, read, system, thrown, write};

/// True when a record's data claims to be encrypted for the members of a shared list.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = isShared)]
pub fn is_shared(data: JsValue) -> bool {
    read::<Value>(data).is_ok_and(|value| taskies_crypto::claims_shared(&value))
}

fn part(name: &str) -> Result<Part, JsValue> {
    match name {
        "shared" => Ok(Part::Shared),
        "own" => Ok(Part::Own),
        _ => Err(invalid("a record has the parts shared and own")),
    }
}

/// Encrypts one part (`shared` or `own`) of record `kind` / `id` of a shared list.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = sealPart)]
pub fn seal_part(
    held: JsValue,
    name: &str,
    kind: &str,
    id: &str,
    data: JsValue,
) -> Result<JsValue, JsValue> {
    let data: Value = read(data)?;
    let envelope =
        taskies_crypto::seal_part(&keys(held)?, &mut system, part(name)?, kind, id, &data);
    write(&envelope.map_err(thrown)?)
}

/// Decrypts one part of record `kind` / `id` of a shared list. Throws `OtherKey`, `Damaged` or
/// `Invalid`.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = openPart)]
pub fn open_part(
    held: JsValue,
    name: &str,
    kind: &str,
    id: &str,
    envelope: JsValue,
) -> Result<JsValue, JsValue> {
    let envelope = taskies_crypto::parse(&read(envelope)?).map_err(thrown)?;
    let data = taskies_crypto::open_part(&keys(held)?, part(name)?, kind, id, &envelope);
    write(&data.map_err(thrown)?)
}

fn identity(text: &str) -> Result<Identity, JsValue> {
    Identity::import(text).map_err(thrown)
}

/// A new sharing key for the account with the server's id `account`.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = generateIdentity)]
pub fn generate_identity(account: &str) -> Result<String, JsValue> {
    let identity = Identity::generate(&mut system, account).map_err(thrown)?;
    Ok(identity.export().to_string())
}

/// The public half of a sharing key.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = publicKey)]
pub fn public_key(own: &str) -> Result<JsValue, JsValue> {
    write(&identity(own)?.public())
}

/// The six groups of five digits two people compare.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = keyCode)]
pub fn key_code(account: &str, key: JsValue) -> Result<String, JsValue> {
    let key: PublicKey = read(key)?;
    key.code(account).map_err(thrown)
}

fn whole(value: f64) -> Result<i64, JsValue> {
    Ok(epoch(Some(value))?.unwrap_or_default())
}

/// The `PUT /auth/sharing` body, sealed under the account's data key. It holds a proof, so keep it
/// out of logs.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = saveSharing)]
pub fn save_sharing(
    own: &str,
    held: JsValue,
    trust: JsValue,
    revision: f64,
) -> Result<JsValue, JsValue> {
    let trust: Trust = read(trust)?;
    let saved = identity(own)?.save(&mut system, &keys(held)?, &trust, whole(revision)?);
    write(&saved.map_err(thrown)?)
}

#[derive(Serialize)]
struct Opened {
    identity: Zeroizing<String>,
    trust: Trust,
}

/// Who can open the account: `server` or `only_my_devices`.
fn access(value: &str) -> Result<Access, JsValue> {
    match value {
        "server" => Ok(Access::Server),
        "only_my_devices" => Ok(Access::OnlyMyDevices),
        _ => Err(invalid("the access is server or only_my_devices")),
    }
}

/// The sharing key and trust of `account`, at least at revision `seen`. Throws `OtherKey`,
/// `Rollback` or `Damaged`.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = openSharing)]
pub fn open_sharing(
    sharing: JsValue,
    held: JsValue,
    account: &str,
    seen: f64,
    open_to: &str,
) -> Result<JsValue, JsValue> {
    let sharing: Sharing = read(sharing)?;
    let (identity, trust) = sharing
        .open(&keys(held)?, account, whole(seen)?, access(open_to)?)
        .map_err(thrown)?;
    let identity = identity.export();
    write(&Opened { identity, trust })
}

/// A new sharing key in place of `own`, and the trust that keeps the old one.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = replaceIdentity)]
pub fn replace_identity(trust: JsValue, own: &str) -> Result<JsValue, JsValue> {
    let mut trust: Trust = read(trust)?;
    let identity = trust
        .replace(&mut system, &identity(own)?)
        .map_err(thrown)?
        .export();
    write(&Opened { identity, trust })
}

/// What is known about `key`: `new`, `accepted`, `verified` or `changed`.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen]
pub fn familiarity(trust: JsValue, account: &str, key: JsValue) -> Result<String, JsValue> {
    let trust: Trust = read(trust)?;
    let key: PublicKey = read(key)?;
    let known = trust.familiarity(account, &key).map_err(thrown)?;
    Ok(match known {
        Familiarity::New => "new",
        Familiarity::Accepted => "accepted",
        Familiarity::Verified => "verified",
        Familiarity::Changed => "changed",
    }
    .to_owned())
}

/// `trust` with `key` accepted as `account`'s.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = acceptKey)]
pub fn accept_key(
    trust: JsValue,
    account: &str,
    key: JsValue,
    verified: bool,
) -> Result<JsValue, JsValue> {
    let mut trust: Trust = read(trust)?;
    let key: PublicKey = read(key)?;
    trust.accept(account, &key, verified).map_err(thrown)?;
    write(&trust)
}

#[derive(Serialize)]
struct Changed {
    group: GroupExport,
    change: GroupChange,
    trust: Trust,
}

/// A new group with the caller's account alone in it, and the request that creates it. That holds
/// the proof of the account's data key `held`, so keep it out of logs.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = createGroup)]
pub fn create_group(
    own: &str,
    held: JsValue,
    trust: JsValue,
    open_to: &str,
) -> Result<JsValue, JsValue> {
    let mut trust: Trust = read(trust)?;
    let identity = identity(own)?;
    let seat = Seat {
        account: identity.account().to_owned(),
        key: identity.public(),
        manager: true,
    };
    let id = rsauth::vault::new_id(&mut system);
    let keys = keys(held)?;
    let caller = Caller {
        identity: &identity,
        keys: &keys,
        access: access(open_to)?,
    };
    let (group, change) =
        Group::create(&mut system, caller, &mut trust, &id, &[seat]).map_err(thrown)?;
    write(&Changed {
        group: group.export(),
        change,
        trust,
    })
}

#[derive(Serialize)]
struct OpenedGroup {
    group: GroupExport,
    trust: Trust,
}

/// A group from the server's answer after checking its headers. Throws `Untrusted` or
/// `KeyChanged` with the manager's `account`, and `Forged`, `Rollback` or `Unproven` when the
/// server cannot be trusted with it.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = openGroup)]
pub fn open_group(
    own: &str,
    trust: JsValue,
    id: &str,
    state: JsValue,
    open_to: &str,
) -> Result<JsValue, JsValue> {
    let mut trust: Trust = read(trust)?;
    let state: GroupState = read(state)?;
    let group = identity(own)?
        .open_group(&mut trust, id, &state, access(open_to)?)
        .map_err(thrown)?
        .export();
    write(&OpenedGroup { group, trust })
}

fn group(value: JsValue) -> Result<Group, JsValue> {
    Group::import(read(value)?).map_err(thrown)
}

/// The proof of the account's data key that deletes a group. Keep it out of logs.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = vaultProof)]
pub fn vault_proof(held: JsValue) -> Result<String, JsValue> {
    Ok(keys(held)?.proof())
}

/// The group with `seats` as its members, and the request that changes it, which holds the proof
/// of the account's data key `held`. It gets a new key when somebody is gone, or with `renew`.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = changeGroup)]
pub fn change_group(
    current: JsValue,
    own: &str,
    held: JsValue,
    trust: JsValue,
    seats: JsValue,
    renew: bool,
    open_to: &str,
) -> Result<JsValue, JsValue> {
    let mut trust: Trust = read(trust)?;
    let seats: Vec<Seat> = read(seats)?;
    let identity = identity(own)?;
    let keys = keys(held)?;
    let caller = Caller {
        identity: &identity,
        keys: &keys,
        access: access(open_to)?,
    };
    let (group, change) = group(current)?
        .change(&mut system, caller, &mut trust, &seats, renew)
        .map_err(thrown)?;
    write(&Changed {
        group: group.export(),
        change,
        trust,
    })
}

/// The key of a group, or its earlier one with the id `kid`. Throws `OtherKey`.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = groupKeys)]
pub fn group_keys(current: JsValue, kid: Option<String>) -> Result<JsValue, JsValue> {
    let group = group(current)?;
    let keys = match kid {
        Some(kid) => cached(&group.key(&kid).map_err(thrown)?),
        None => cached(group.keys()),
    };
    write(&keys?)
}

/// Whether the group still lists an earlier key of this account: its manager renews it before
/// anything is written to it.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = needsRenewal)]
pub fn needs_renewal(current: JsValue, own: &str) -> Result<bool, JsValue> {
    group(current)?
        .needs_renewal(&identity(own)?)
        .map_err(thrown)
}
