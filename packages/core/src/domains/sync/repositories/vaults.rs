//! Current vault identities for opaque sync, plus one scoped, audited account operation.

use async_trait::async_trait;
use std::{fmt, future::Future, pin::Pin};
use taskies_crypto::{KeyRing, Keys, RetiredKey, Trust, VaultStatus};
use uuid::Uuid;

use crate::domains::sync::repositories::record_repository::{RecordRepository, SharedTransaction};
use crate::shared::errors::DomainResult;

/// Keys scoped to one audited job. Never persist or return them.
pub struct OpenAccount {
    pub keys: Keys,
    /// Only the requested lists that this account could open.
    pub ring: KeyRing,
    pub trust: Trust,
    pub retired: Vec<RetiredKey>,
    pub status: VaultStatus,
}

impl fmt::Debug for OpenAccount {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OpenAccount")
            .finish_non_exhaustive()
    }
}

pub struct JobRecords<'a> {
    pub repository: &'a dyn RecordRepository,
    pub groups: &'a [String],
    pub shared: bool,
}

impl fmt::Debug for JobRecords<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("JobRecords").finish_non_exhaustive()
    }
}

/// The keys and checked transaction exist only for the job.
pub type VaultJob<'a> = Box<
    dyn FnOnce(
            OpenAccount,
            SharedTransaction,
        ) -> Pin<Box<dyn Future<Output = DomainResult<()>> + Send + 'a>>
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
        _records: JobRecords<'_>,
        _job: VaultJob<'_>,
    ) -> DomainResult<()> {
        Ok(())
    }

    /// The current key of the user's vault, `None` when the user has none.
    async fn status(&self, user: Uuid) -> DomainResult<Option<VaultStatus>>;
}
