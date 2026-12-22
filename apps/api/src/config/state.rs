use std::sync::Arc;

use rsauth::RsAuth;
use taskies_core::{AttachmentService, BackupService, SharingService, SyncService};
use taskies_database::DbPool;

use crate::config::AppConfig;

/// Shared state handed to every handler via `State<AppState>`.
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<AppConfig>,
    pub db: DbPool,
    /// Finds and names the people lists are shared with.
    pub auth: RsAuth,
    pub sync: Arc<SyncService>,
    pub sharing: Arc<SharingService>,
    pub attachments: Arc<AttachmentService>,
    pub backups: Arc<BackupService>,
}
