use std::fmt;
use std::sync::Arc;

use rsauth::RsAuth;
use taskies_core::{AttachmentService, BackupService, SharingService, SyncService, UsageLimit};
use taskies_database::DbPool;

use crate::config::AppConfig;
use crate::helpers::groups::ListWrites;

/// Shared state handed to every handler via `State<AppState>`.
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<AppConfig>,
    pub db: DbPool,
    /// Finds and names the people lists are shared with.
    pub auth: RsAuth,
    pub sync: Arc<SyncService>,
    pub sharing: Arc<SharingService>,
    pub(crate) list_writes: Arc<dyn ListWrites>,
    pub attachments: Arc<AttachmentService>,
    pub backups: Arc<BackupService>,
    /// What each account asks of the AI provider in an hour.
    pub answers: Arc<UsageLimit>,
}

impl fmt::Debug for AppState {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AppState")
            .field("environment", &self.config.environment)
            .finish_non_exhaustive()
    }
}
