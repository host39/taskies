//! Encrypted records for tests (`docs/e2ee.md`). The server never decrypts, so a fixed key does.

use rsauth::ports::Kid;
use rsauth::vault::{self, DataKey, Keys};
use serde_json::Value;
use taskies_crypto::VaultStatus;

/// The key of [`envelope`] and [`status`].
fn keys() -> Keys {
    Keys::new(DataKey::new([9; 32]), vault::Kid::new([7; 16]))
}

/// The key id of [`envelope`] and [`status`].
pub fn kid() -> String {
    keys().kid().to_string()
}

/// A vault whose key id is `kid`.
pub fn status(kid: &str) -> VaultStatus {
    VaultStatus::new(Kid::parse(kid, "kid").expect("key id"), 1)
}

/// `data` of record `kind` / `id`, encrypted with a fixed key.
pub fn envelope(kind: &str, id: &str, data: &Value) -> Value {
    let mut counter = 0u8;
    let mut source = |bytes: &mut [u8]| {
        for byte in bytes {
            counter = counter.wrapping_add(1);
            *byte = counter;
        }
    };
    let sealed = taskies_crypto::seal(&keys(), &mut source, kind, id, data).expect("sealed");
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
    async fn status(
        &self,
        _user: uuid::Uuid,
    ) -> crate::shared::errors::DomainResult<Option<VaultStatus>> {
        Ok(self.0.lock().expect("vault lock").as_deref().map(status))
    }
}
