use std::sync::Arc;

use taskies_core::{AttachmentService, BackupService, SyncService};
use taskies_database::DbPool;

use crate::config::AppConfig;

/// Shared state handed to every handler via `State<AppState>`.
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<AppConfig>,
    pub db: DbPool,
    pub sync: Arc<SyncService>,
    pub attachments: Arc<AttachmentService>,
    pub backups: Arc<BackupService>,
}
