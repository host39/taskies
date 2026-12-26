//! The sync service's view of rsauth's current account and group keys.

use async_trait::async_trait;
use rsauth::{AuthError, GroupId, RsAuth, UserId, VaultStatus};
use std::fmt;
use taskies_core::domains::sync::repositories::VaultJob;
use taskies_core::{DomainError, DomainResult, Vaults};
use uuid::Uuid;

pub struct AuthVaults {
    auth: RsAuth,
}

impl fmt::Debug for AuthVaults {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("AuthVaults").finish_non_exhaustive()
    }
}

impl AuthVaults {
    pub fn new(auth: RsAuth) -> Self {
        Self { auth }
    }
}

#[async_trait]
impl Vaults for AuthVaults {
    async fn with_milestones(&self, user: Uuid, job: VaultJob<'_>) -> DomainResult<()> {
        let opened = self
            .auth
            .vault()
            .open_for(
                UserId::from(user),
                "Milestones paired records",
                |key| async move {
                    let keys =
                        rsauth::vault::keys_of(&key).map_err(|_| AuthError::ServerKeyLost)?;
                    Ok::<_, AuthError>(job(keys).await)
                },
            )
            .await;
        match opened {
            Ok(result) => result,
            Err(AuthError::VaultClosed | AuthError::VaultMissing | AuthError::ServerKeyLost) => {
                Ok(())
            }
            Err(error) => Err(DomainError::internal("api.vault.milestones.failed", error)),
        }
    }

    async fn status(&self, user: Uuid) -> DomainResult<Option<VaultStatus>> {
        self.auth
            .vault()
            .status(UserId::from(user))
            .await
            .map_err(|error| DomainError::internal("api.vault.status.failed", error))
    }

    async fn group(&self, user: Uuid, group: &str) -> DomainResult<Option<VaultStatus>> {
        // Devices write the id into their records: one that is no id names no group.
        let Ok(group) = GroupId::parse(group, "group") else {
            return Ok(None);
        };
        let place = self
            .auth
            .sharing()
            .membership(group, UserId::from(user))
            .await
            .map_err(|error| DomainError::internal("api.vault.group.failed", error))?;
        Ok(place.map(|place| place.status()))
    }
}
