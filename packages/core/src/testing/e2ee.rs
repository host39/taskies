//! Encrypted records for tests (`docs/e2ee.md`), from the crate that owns the format, and a vault
//! port to go with them.

use taskies_crypto::VaultStatus;

pub use taskies_crypto::testing::{envelope, file, group_kid, kid, shared, status};

/// A vault port with one answer for every user, which a test can change.
#[derive(Default, Debug)]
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

    async fn group(
        &self,
        _user: uuid::Uuid,
        _group: &str,
    ) -> crate::shared::errors::DomainResult<Option<VaultStatus>> {
        Ok(None)
    }
}
