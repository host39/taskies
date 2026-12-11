//! Storage port for backup settings and the list of a user's backups. The backup files
//! themselves live in a [`crate::BlobStore`] of their own.

use async_trait::async_trait;
use uuid::Uuid;

use crate::domains::backups::entities::{Settings, Snapshot, State};
use crate::shared::errors::DomainResult;

#[async_trait]
pub trait BackupRepository: Send + Sync {
    /// The user's settings and schedule state, `None` before they saved any.
    async fn state(&self, user: Uuid) -> DomainResult<Option<State>>;

    /// Saves the settings and the next scheduled run, keeping the failure state.
    async fn save(&self, user: Uuid, settings: &Settings, next_at: Option<i64>)
    -> DomainResult<()>;

    /// Users whose next scheduled run is at or before `now`, with their settings, at most
    /// `limit`, earliest first.
    async fn due(&self, now: i64, limit: usize) -> DomainResult<Vec<(Uuid, Settings)>>;

    /// Records the end of a run: the next slot, and the failure (time and reason) or `None`
    /// after a success. A user without saved settings is left alone.
    async fn finish(
        &self,
        user: Uuid,
        next_at: Option<i64>,
        failure: Option<(i64, String)>,
    ) -> DomainResult<()>;

    /// The user's backups, newest first.
    async fn list(&self, user: Uuid) -> DomainResult<Vec<Snapshot>>;

    async fn add(&self, user: Uuid, snapshot: &Snapshot) -> DomainResult<()>;

    async fn remove(&self, user: Uuid, id: Uuid) -> DomainResult<()>;
}
