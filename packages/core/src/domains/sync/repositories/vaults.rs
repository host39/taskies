//! Current vault identities for opaque sync, plus one scoped, audited account operation.

use async_trait::async_trait;
use std::{future::Future, pin::Pin};
use taskies_crypto::VaultStatus;
use uuid::Uuid;

use crate::shared::errors::DomainResult;

/// The keys are dropped before the RSAuth operation returns. Never store or return them.
pub type VaultJob<'a> = Box<
    dyn FnOnce(taskies_crypto::Keys) -> Pin<Box<dyn Future<Output = DomainResult<()>> + Send + 'a>>
        + Send
        + 'a,
>;

#[async_trait]
pub trait Vaults: Send + Sync {
    /// Run only when the server holds a usable slot. Device-only vaults leave the job uncalled.
    async fn with_milestones(&self, _user: Uuid, _job: VaultJob<'_>) -> DomainResult<()> {
        Ok(())
    }

    /// The current key of the user's vault, `None` when the user has none.
    async fn status(&self, user: Uuid) -> DomainResult<Option<VaultStatus>>;

    /// The current key of a sharing group, `None` when the user is not in it.
    async fn group(&self, user: Uuid, group: &str) -> DomainResult<Option<VaultStatus>>;
}
