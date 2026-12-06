//! Encrypted records for tests (`docs/e2ee.md`). The server never decrypts, so a fixed key and
//! a keyring with the right shape (not made from a passphrase, which would be slow) suffice.

use serde_json::{Value, json};
use taskies_crypto::encoding::encode;
use taskies_crypto::{DataKey, Envelope};

/// The key id of [`keyring`] and [`envelope`].
pub fn kid() -> String {
    encode(&[7; 16])
}

/// A keyring record's data with the shape the server checks.
pub fn keyring(enabled: bool, updated_at: i64) -> Value {
    let wraps = json!({
        "passphrase": {
            "kdf": { "alg": "argon2id", "m": 65536, "t": 10, "p": 1, "salt": encode(&[1; 16]) },
            "nonce": encode(&[2; 24]),
            "ct": encode(&[3; 48])
        },
        "recovery": { "nonce": encode(&[4; 24]), "ct": encode(&[5; 48]) }
    });
    let mut data = json!({
        "id": "keyring", "v": 1, "enabled": enabled, "kid": kid(),
        "seal": { "nonce": encode(&[6; 24]), "tag": encode(&[8; 16]) },
        "updatedAt": updated_at
    });
    if enabled && let (Some(data), Some(wraps)) = (data.as_object_mut(), wraps.as_object()) {
        data.extend(wraps.clone());
    }
    data
}

/// `data` of record `kind` / `id` encrypted with a fixed key; `size` for attachments.
pub fn envelope(kind: &str, id: &str, data: &Value, size: Option<u64>) -> Value {
    let mut counter = 0u8;
    let mut source = |bytes: &mut [u8]| {
        for byte in bytes {
            counter = counter.wrapping_add(1);
            *byte = counter;
        }
    };
    let sealed = Envelope::seal(
        &DataKey::new([9; 32]),
        &kid(),
        kind,
        id,
        data,
        size,
        &mut source,
    )
    .expect("sealed");
    serde_json::to_value(sealed).expect("json")
}

/// A vault port with one answer for every user, which a test can change.
#[derive(Default)]
pub struct FixedVault(std::sync::Mutex<Option<String>>);

impl FixedVault {
    pub fn set(&self, kid: Option<String>) {
        *self.0.lock().expect("vault lock") = kid;
    }
}

#[async_trait::async_trait]
impl crate::domains::sync::Vaults for FixedVault {
    async fn kid(&self, _user: uuid::Uuid) -> crate::shared::errors::DomainResult<Option<String>> {
        Ok(self.0.lock().expect("vault lock").clone())
    }
}
