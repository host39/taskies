//! Encrypted records for tests (`docs/e2ee.md`), from the crate that owns the format, and a vault
//! port to go with them.

use taskies_crypto::{KeyRing, VaultStatus};

use crate::domains::sync::repositories::{OpenAccount, VaultJob};

pub use taskies_crypto::testing::{envelope, file, group_kid, kid, shared, status};

/// A vault port with one answer for every user, which a test can change.
#[derive(Default, Debug)]
pub struct FixedVault(std::sync::Mutex<Option<String>>, bool);

impl FixedVault {
    pub fn managed() -> Self {
        Self(std::sync::Mutex::new(Some(kid())), true)
    }

    pub fn set(&self, kid: Option<String>) {
        *self.0.lock().expect("vault lock") = kid;
    }
}

#[async_trait::async_trait]
impl crate::domains::sync::Vaults for FixedVault {
    async fn with_milestones(
        &self,
        _user: uuid::Uuid,
        _groups: &[String],
        job: VaultJob<'_>,
    ) -> crate::DomainResult<()> {
        if self.1 && *self.0.lock().expect("vault lock") == Some(kid()) {
            job(OpenAccount {
                keys: taskies_crypto::testing::keys(),
                ring: KeyRing::new(),
            })
            .await?;
        }
        Ok(())
    }

    async fn status(
        &self,
        _user: uuid::Uuid,
    ) -> crate::shared::errors::DomainResult<Option<VaultStatus>> {
        Ok(self.0.lock().expect("vault lock").as_deref().map(status))
    }
}
