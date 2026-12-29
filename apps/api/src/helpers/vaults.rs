//! The sync service's view of rsauth's current account and group keys.

use std::collections::HashMap;
use std::fmt;

use async_trait::async_trait;
use rsauth::{AuthError, GroupId, RsAuth, UserId, VaultStatus};
use sqlx::PgConnection;
use taskies_core::domains::sync::repositories::VaultJob;
use taskies_core::{DomainError, DomainResult, Vaults};
use taskies_database::repositories::groups::GroupKeys;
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

#[async_trait]
impl GroupKeys for AuthVaults {
    async fn hold(
        &self,
        connection: &mut PgConnection,
        user: Uuid,
        groups: &[String],
    ) -> DomainResult<HashMap<String, VaultStatus>> {
        let named: Vec<_> = groups
            .iter()
            .filter_map(|name| GroupId::parse(name, "group").ok().map(|id| (name, id)))
            .collect();
        if named.is_empty() {
            return Ok(HashMap::new());
        }

        let user = UserId::from(user);
        let ids: Vec<_> = named.iter().map(|(_, id)| *id).collect();
        let mut sharing = self.auth.sharing_on(connection);
        let failed = |error| DomainError::internal("api.vault.group.failed", error);

        // Missing groups fail a lock request. Check visible memberships first so an unknown
        // group is rejected per record, then read the keys again while the groups are held.
        let visible: Vec<_> = sharing
            .memberships(user, &ids)
            .await
            .map_err(failed)?
            .into_iter()
            .map(|member| member.group)
            .collect();
        if visible.is_empty() {
            return Ok(HashMap::new());
        }
        sharing.lock(&visible).await.map_err(|error| match error {
            AuthError::SharingConflict => DomainError::business_rule(
                "The group keys changed. Try syncing again.",
                "SHARING_CONFLICT",
            ),
            error => failed(error),
        })?;
        let current: HashMap<_, _> = sharing
            .memberships(user, &visible)
            .await
            .map_err(failed)?
            .into_iter()
            .map(|member| (member.group, member.status()))
            .collect();
        Ok(named
            .into_iter()
            .filter_map(|(name, id)| Some((name.clone(), current.get(&id)?.clone())))
            .collect())
    }
}
