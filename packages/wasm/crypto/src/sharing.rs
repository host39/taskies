use serde_json::Value;
use taskies_crypto::Part;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

use crate::vault::keys;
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
