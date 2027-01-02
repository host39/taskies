//! The sync service's view of rsauth's current account and group keys.

use std::collections::{BTreeSet, HashMap};
use std::fmt;

use async_trait::async_trait;
use rsauth::vault::{
    Access, Caller, GroupState, KeyRing, Keys, Trust, VaultError, to_group, to_keys, to_sharing,
};
use rsauth::{AuthError, AuthResult, GroupId, JobSharing, JobVault, RsAuth, UserId, VaultStatus};
use sqlx::{PgConnection, Postgres, Transaction};
use taskies_core::domains::sync::repositories::{CheckedVault, JobRecords, OpenAccount, VaultJob};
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

    /// Finish the authorized lookups before the job takes a record connection.
    async fn private_lists(
        &self,
        vault: &JobVault,
        keys: &Keys,
        groups: &[String],
    ) -> AuthResult<(KeyRing, Trust)> {
        let mut ring = KeyRing::new();
        let ids: BTreeSet<_> = groups
            .iter()
            .filter_map(|id| GroupId::parse(id, "group").ok())
            .collect();
        if ids.is_empty() {
            return Ok((ring, Trust::new()));
        }

        let sharing = self.auth.sharing().for_job(vault);
        let access = Access::Server;
        let (identity, mut trust) = to_sharing(&sharing.get().await?)
            .open(keys, &vault.user().to_string(), 0, access)
            .map_err(|error| job_key_error("identity", &error))?;
        let mut answers = Vec::new();
        for id in ids {
            if let Some(group) = private_group(&sharing, id).await? {
                answers.push((id.to_string(), Some(group)));
            }
        }
        let caller = Caller {
            identity: &identity,
            keys,
            access,
        };
        let _ = ring.begin(access, &trust);
        let refused = ring
            .retry(caller, &mut trust, answers)
            .map_err(|error| job_key_error("group-ring", &error))?;
        for (group, error) in refused {
            tracing::warn!(group, %error, "api.vault.milestones.group-refused");
        }
        Ok((ring, trust))
    }
}

fn job_key_error(stage: &'static str, error: &VaultError) -> AuthError {
    let cause = match error {
        VaultError::Invalid(_) => "invalid_format",
        VaultError::UnknownScheme(_)
        | VaultError::UnknownVaultScheme(_)
        | VaultError::UnknownAlgorithm(_) => "unsupported_format",
        VaultError::OtherKey => "key_mismatch",
        VaultError::Damaged => "damaged",
        VaultError::Seal => "invalid_seal",
        VaultError::Restored | VaultError::Rollback => "stale_state",
        _ => "key_unavailable",
    };
    tracing::warn!(stage, cause, "api.vault.milestones.key-unavailable");
    AuthError::ServerKeyLost
}

async fn private_group(sharing: &JobSharing<'_>, id: GroupId) -> AuthResult<Option<GroupState>> {
    let Some(mut group) = private_group_page(sharing, id, None, None).await? else {
        return Ok(None);
    };
    let mut position = (0, 0);
    while let Some(rest) = group.rest {
        if rest.from < position.0 || rest.past < position.1 || (rest.from, rest.past) == position {
            return Err(AuthError::ServerKeyLost);
        }
        position = (rest.from, rest.past);
        let Some(next) = private_group_page(sharing, id, Some(rest.from), Some(rest.past)).await?
        else {
            return Ok(None);
        };
        group.extend(next);
    }
    Ok(Some(group))
}

async fn private_group_page(
    sharing: &JobSharing<'_>,
    id: GroupId,
    from: Option<i64>,
    past: Option<i64>,
) -> AuthResult<Option<GroupState>> {
    match sharing.group(id, from, past).await {
        // A list can be shared between pages. Never open a member grant.
        Ok(view) if view.own.is_some() && view.headers.is_empty() => Ok(Some(to_group(&view))),
        Ok(_) | Err(AuthError::NotFound { .. }) => Ok(None),
        Err(error) => Err(error),
    }
}

#[async_trait]
impl Vaults for AuthVaults {
    async fn with_milestones(
        &self,
        user: Uuid,
        groups: &[String],
        records: JobRecords<'_>,
        job: VaultJob<'_>,
    ) -> DomainResult<()> {
        let opened = self
            .auth
            .vault()
            .open_for_job(
                UserId::from(user),
                "Milestones paired records",
                async move |vault| {
                    let keys = to_keys(vault.key())
                        .map_err(|error| job_key_error("account-key", &error))?;
                    let (ring, trust) = self.private_lists(vault, &keys, groups).await?;
                    let locked: BTreeSet<_> = ring
                        .groups()
                        .map(|(id, _)| id)
                        .chain(records.groups.iter().map(String::as_str))
                        .collect();
                    let locked: Vec<_> = locked.into_iter().map(str::to_owned).collect();
                    let transaction = records
                        .repository
                        .begin_vault_job(user, &locked, records.shared, vault)
                        .await;
                    Ok::<_, AuthError>(match transaction {
                        Ok(Some((transaction, checked))) => {
                            job(
                                OpenAccount {
                                    keys,
                                    ring,
                                    trust,
                                    retired: checked.retired,
                                    status: checked.status,
                                },
                                transaction,
                            )
                            .await
                        }
                        Ok(None) => Ok(()),
                        Err(error) => Err(error),
                    })
                },
            )
            .await;
        match opened {
            Ok(result) => result,
            Err(
                AuthError::VaultClosed
                | AuthError::VaultMissing
                | AuthError::ServerKeyLost
                | AuthError::VaultConflict
                | AuthError::Unauthorized
                | AuthError::AccountPending,
            ) => Ok(()),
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
}

#[async_trait]
impl GroupKeys for AuthVaults {
    async fn check_job(
        &self,
        transaction: &mut Transaction<'_, Postgres>,
        job: &JobVault,
    ) -> DomainResult<Option<CheckedVault>> {
        let (status, retired) = match self.auth.check_job_on(transaction, job).await {
            Ok(checked) => checked,
            Err(
                AuthError::VaultClosed
                | AuthError::VaultMissing
                | AuthError::VaultConflict
                | AuthError::Unauthorized
                | AuthError::AccountPending,
            ) => return Ok(None),
            Err(error) => return Err(DomainError::internal("api.vault.job.check.failed", error)),
        };
        let retired = retired
            .into_iter()
            .map(|retired| {
                let (next_kid, seal, wrap) = retired.next.map_or((None, None, None), |next| {
                    (
                        Some(next.kid.as_str().to_owned()),
                        Some(next.seal.as_str().to_owned()),
                        Some(next.wrap.as_str().to_owned()),
                    )
                });
                rsauth::vault::RetiredKey {
                    kid: retired.kid.as_str().to_owned(),
                    epoch: retired.epoch,
                    next_kid,
                    seal,
                    wrap,
                }
            })
            .collect();
        Ok(Some(CheckedVault { status, retired }))
    }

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

#[cfg(test)]
#[path = "../../tests/helpers/vaults.rs"]
mod tests;
