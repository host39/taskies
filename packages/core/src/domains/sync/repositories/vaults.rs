//! Current vault identities for opaque sync, plus one scoped, audited account operation.

use async_trait::async_trait;
use std::{fmt, future::Future, pin::Pin};
use taskies_crypto::{KeyRing, Keys, VaultStatus};
use uuid::Uuid;

use crate::shared::errors::DomainResult;

/// Keys scoped to one audited job. Never persist or return them.
pub struct OpenAccount {
    pub keys: Keys,
    /// Only the requested lists that this account could open.
    pub ring: KeyRing,
}

impl fmt::Debug for OpenAccount {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OpenAccount")
            .finish_non_exhaustive()
    }
}

/// The keys are dropped before the RSAuth operation returns. Never store or return them.
pub type VaultJob<'a> = Box<
    dyn FnOnce(OpenAccount) -> Pin<Box<dyn Future<Output = DomainResult<()>> + Send + 'a>>
        + Send
        + 'a,
>;

#[async_trait]
pub trait Vaults: Send + Sync {
    /// Run only when the server holds a usable slot. Device-only vaults leave the job uncalled.
    async fn with_milestones(
        &self,
        _user: Uuid,
        _groups: &[String],
        _job: VaultJob<'_>,
    ) -> DomainResult<()> {
        Ok(())
    }

    /// The current key of the user's vault, `None` when the user has none.
    async fn status(&self, user: Uuid) -> DomainResult<Option<VaultStatus>>;
}
