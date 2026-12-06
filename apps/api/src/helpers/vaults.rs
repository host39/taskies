//! The sync service's view of rsauth's key vault (`docs/e2ee.md`): only whether a user has one,
//! and its key id.

use async_trait::async_trait;
use rsauth::{RsAuth, UserId};
use taskies_core::{DomainError, DomainResult, Vaults};
use uuid::Uuid;

pub struct AuthVaults {
    auth: RsAuth,
}

impl AuthVaults {
    pub fn new(auth: RsAuth) -> Self {
        Self { auth }
    }
}

#[async_trait]
impl Vaults for AuthVaults {
    async fn kid(&self, user: Uuid) -> DomainResult<Option<String>> {
        // The composition root turns the vault on, so a missing service is a setup error.
        let service = self
            .auth
            .vault()
            .ok_or_else(|| DomainError::internal("api.vault.missing", "the rsauth vault is off"))?;
        let status = service
            .status(UserId::from(user))
            .await
            .map_err(|error| DomainError::internal("api.vault.status.failed", error))?;
        Ok(status.map(|status| status.kid.as_str().to_owned()))
    }
}
