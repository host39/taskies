//! Composition root: parse configuration, install the logger, create the database pool, prepare
//! the schema, build rsauth and the services, and build the app.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use rsauth::smtp::{SmtpConfig, SmtpMailer};
use rsauth::{AuthConfig, RsAuth, STARTED_OVER_PAGE};
use taskies_core::{
    AttachmentService, BackupService, BlobStore, BoxError, CleanupReport, Clock, DomainResult,
    Ports,
};
use taskies_database::operations::migrate;
use taskies_database::{
    DbPool, Env, SqlxBackupRepository, SqlxRecordRepository, SqlxShareRepository,
    storage_installation,
};
use taskies_logger::LoggerOptions;
use taskies_storage::{LocalBlobs, S3Blobs, verify_installation};

use crate::config::{AppConfig, StorageConfig};
use crate::helpers::system::SystemClock;
use crate::helpers::vaults::AuthVaults;
use crate::helpers::web::Web;
use crate::{AppDependencies, backup_service, configured_app};

/// How often expired sessions and stale sign-in failures are purged.
const PURGE_INTERVAL: Duration = Duration::from_secs(60 * 60);
const GROUP_RENEWAL_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// How often attachment files whose record is gone are deleted.
const CLEAN_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// How often due scheduled backups are looked for.
const BACKUP_INTERVAL: Duration = Duration::from_secs(60);
/// How long a backup file no backup lists is kept before cleanup (a backup being written).
const BACKUP_GRACE: i64 = 60 * 60 * 1000;

pub struct ApiContext {
    pub config: AppConfig,
    pub app: Router,
    pub db: DbPool,
    pub auth: RsAuth,
    /// Attachments on the same storage as the app, for the cleanup job.
    pub attachments: Arc<AttachmentService>,
    /// Server backups, for the scheduler and the cleanup job.
    pub backups: Arc<BackupService>,
    cleanup: CleanupStores,
}

#[derive(Clone)]
struct CleanupStores {
    attachments: Arc<dyn BlobStore>,
    backups: Arc<dyn BlobStore>,
}

async fn cleanup_matches(db: &DbPool, storage: &dyn BlobStore, store: &str) -> bool {
    let result: Result<(), BoxError> = async {
        let installation = storage_installation(db).await?;
        verify_installation(storage, installation, store).await?;
        Ok(())
    }
    .await;
    if let Err(error) = result {
        tracing::error!(store, error = %error, "api.storage.cleanup-refused");
        return false;
    }
    true
}

fn log_cleanup(store: &str, result: DomainResult<CleanupReport>) {
    let report = match result {
        Ok(report) => report,
        Err(error) => {
            tracing::error!(store, error = %error, "api.storage.cleanup-refused");
            return;
        }
    };
    let failed = report.failures.len();
    for (user, error) in report.failures {
        tracing::error!(store, user_id = %user, error = %error, "api.storage.cleanup-account-failed");
    }
    if let Some(error) = report.blocked {
        tracing::error!(store, failed, error = %error, "api.storage.cleanup-refused");
    } else if report.deleted > 0 || failed > 0 {
        tracing::info!(
            store,
            deleted = report.deleted,
            failed,
            "api.storage.cleaned"
        );
    }
}

fn cleanup_interval() -> tokio::time::Interval {
    let mut timer =
        tokio::time::interval_at(tokio::time::Instant::now() + CLEAN_INTERVAL, CLEAN_INTERVAL);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    timer
}

impl fmt::Debug for ApiContext {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ApiContext")
            .field("environment", &self.config.environment)
            .finish_non_exhaustive()
    }
}

/// Sets rustls's process default to aws-lc-rs with the hybrid X25519MLKEM768 exchange first.
/// The SMTP mailer uses this default, and rustls cannot choose one if several providers are linked.
pub fn install_tls() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

impl ApiContext {
    /// Builds the context from the process environment. Must run inside a Tokio runtime, and the
    /// database must answer: the schema is prepared first, then rsauth checks its own.
    pub async fn create() -> Result<Self, BoxError> {
        install_tls();
        let env = Env::load();
        let config = AppConfig::parse(&env)?;
        taskies_logger::init(LoggerOptions {
            environment: config.environment,
            level: config.log_level,
        })?;

        migrate::prepare_startup(&config.db, config.auto_migrate).await?;
        let db = taskies_database::create_pool(&config.db);
        // rsauth's SMTP mailer (`AUTH_SMTP_*`) sends email sign-in codes, password recovery,
        // and signup approval mail; rsauth fails to start without one while those are on.
        let vars = auth_vars(&env);
        let mut builder = RsAuth::builder()
            .pool(db.clone())
            .clients_show_recovery_key()
            .config(AuthConfig::parse(&vars)?);
        if let Some(smtp) = SmtpConfig::parse(&vars)? {
            builder = builder.mailer(Arc::new(SmtpMailer::start(&smtp).await?));
        }
        let auth = builder.build().await?;
        let vaults = Arc::new(AuthVaults::new(auth.clone()));
        let records = Arc::new(
            SqlxRecordRepository::with_record_quota(db.clone(), config.record_quota)
                .with_group_keys(vaults.clone()),
        );
        let blobs: Arc<dyn BlobStore> = match &config.attachments.storage {
            StorageConfig::Local(dir) => Arc::new(LocalBlobs::new(dir.clone())),
            StorageConfig::S3(s3) => {
                tracing::info!(
                    endpoint = %s3.endpoint,
                    bucket = %s3.bucket,
                    "api.attachments.storage.s3"
                );
                Arc::new(S3Blobs::new(s3)?)
            }
        };
        // The cleanup job works on the same records and files as the routes.
        let attachments = Arc::new(AttachmentService::new(
            records.clone(),
            blobs.clone(),
            config.attachments.quota,
        ));
        if config.backups.key.is_none() {
            tracing::info!("api.backups.off");
        }
        let files = Arc::new(LocalBlobs::new(config.backups.dir.clone()));
        let cleanup = CleanupStores {
            attachments: blobs.clone(),
            backups: files.clone(),
        };
        cleanup_matches(&db, cleanup.attachments.as_ref(), "attachments").await;
        cleanup_matches(&db, cleanup.backups.as_ref(), "backups").await;
        if let StorageConfig::Local(dir) = &config.attachments.storage
            && let (Ok(attachments), Ok(backups)) = (
                tokio::fs::canonicalize(dir).await,
                tokio::fs::canonicalize(&config.backups.dir).await,
            )
            && attachments == backups
        {
            return Err("Attachment and backup storage must use distinct directories.".into());
        }
        let backups = Arc::new(backup_service(
            &config,
            Ports {
                records: records.clone(),
                blobs: blobs.clone(),
                files,
                repository: Arc::new(SqlxBackupRepository::new(db.clone())),
                vaults,
            },
        ));
        let web = env.get("TASKIES_WEB_DIR").map(Web::load).transpose()?;
        let app = configured_app(
            AppDependencies {
                config: config.clone(),
                db: db.clone(),
                auth: auth.clone(),
                records,
                shares: Arc::new(SqlxShareRepository::new(db.clone())),
                blobs,
                backups: backups.clone(),
            },
            web,
        );

        Ok(Self {
            config,
            app,
            db,
            auth,
            attachments,
            backups,
            cleanup,
        })
    }

    /// Deletes expired sessions and stale sign-in failures every hour, for long-running servers.
    pub fn purge_hourly(&self) {
        let service = self.auth.service().clone();
        tokio::spawn(async move {
            let mut hourly = tokio::time::interval(PURGE_INTERVAL);
            loop {
                hourly.tick().await;
                if let Err(error) = service.purge().await {
                    tracing::warn!(error = %error, "api.auth.purge-failed");
                }
            }
        });
    }

    pub fn renew_groups_on_schedule(&self) {
        let auth = self.auth.clone();
        tokio::spawn(async move {
            let mut scheduled = tokio::time::interval(GROUP_RENEWAL_INTERVAL);
            scheduled.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                scheduled.tick().await;
                if let Err(error) = auth.renew_shared_groups().await {
                    tracing::warn!(error = %error, "api.sharing.renew-failed");
                }
            }
        });
    }

    /// Deletes attachment files whose record is deleted or missing, every hour, once they are
    /// older than `ATTACHMENTS_GRACE_HOURS`. For long-running servers.
    pub fn clean_hourly(&self) {
        // A reset can happen while Taskies is stopped. Replay from the epoch on startup.
        // Deleted files are harmless on retry, and a new vault can already use the same IDs.
        let vault = Arc::clone(self.auth.vault());
        let attachments = Arc::clone(&self.attachments);
        let backups = Arc::clone(&self.backups);
        let db = self.db.clone();
        let storage = self.cleanup.clone();
        tokio::spawn(async move {
            let mut hourly = tokio::time::interval(CLEAN_INTERVAL);
            #[expect(
                clippy::default_trait_access,
                reason = "The vault trait determines the timestamp type without a direct jiff dependency"
            )]
            let mut since = Default::default();
            loop {
                hourly.tick().await;
                let attachments_match =
                    cleanup_matches(&db, storage.attachments.as_ref(), "attachments").await;
                let backups_match = cleanup_matches(&db, storage.backups.as_ref(), "backups").await;
                if !attachments_match && !backups_match {
                    continue;
                }
                let mut from = since;
                let mut after = None;
                let mut next = since;
                let mut failed = !attachments_match || !backups_match;
                loop {
                    let resets = match vault.started_over(from, after).await {
                        Ok(resets) => resets,
                        Err(error) => {
                            tracing::warn!(error = %error, "api.vault.resets-failed");
                            failed = true;
                            break;
                        }
                    };
                    let full = resets.len() == STARTED_OVER_PAGE as usize;
                    for reset in resets {
                        let user = reset.user_id.as_uuid();
                        let before = reset.at.as_millisecond();
                        if attachments_match
                            && let Err(error) = attachments.clean_before(user, before).await
                        {
                            tracing::warn!(store = "attachments", error = %error, "api.vault.cleanup-failed");
                            failed = true;
                        }
                        if backups_match
                            && let Err(error) = backups.clean_before(user, before).await
                        {
                            tracing::warn!(store = "backups", error = %error, "api.vault.cleanup-failed");
                            failed = true;
                        }
                        from = reset.at;
                        after = Some(reset.user_id);
                    }
                    if !full {
                        // Overlap catches resets committed out of timestamp order.
                        next = from
                            .checked_sub(Duration::from_secs(60))
                            .map_or(since, |overlap| since.max(overlap));
                        break;
                    }
                }
                if !failed {
                    since = next;
                }
            }
        });

        let service = Arc::clone(&self.attachments);
        let grace = i64::try_from(self.config.attachments.grace.as_millis()).unwrap_or(i64::MAX);
        let db = self.db.clone();
        let storage = Arc::clone(&self.cleanup.attachments);
        tokio::spawn(async move {
            let mut hourly = cleanup_interval();
            loop {
                hourly.tick().await;
                if !cleanup_matches(&db, storage.as_ref(), "attachments").await {
                    continue;
                }
                log_cleanup("attachments", service.clean(SystemClock.now(), grace).await);
            }
        });
    }

    /// Takes the scheduled backups that are due, every minute, and deletes backup files no
    /// backup lists every hour. For long-running servers; does nothing while backups are off.
    pub fn back_up_on_schedule(&self) {
        if !self.backups.enabled() {
            return;
        }
        let service = Arc::clone(&self.backups);
        let db = self.db.clone();
        let storage = Arc::clone(&self.cleanup.backups);
        tokio::spawn(async move {
            let mut minutely = tokio::time::interval(BACKUP_INTERVAL);
            loop {
                minutely.tick().await;
                if !cleanup_matches(&db, storage.as_ref(), "backups").await {
                    continue;
                }
                match service.tick(SystemClock.now()).await {
                    Ok(results) => {
                        for (user, result) in results {
                            match result {
                                Ok(snapshot) => {
                                    tracing::info!(user_id = %user, backup = %snapshot.id, "api.backups.scheduled");
                                }
                                Err(error) => {
                                    tracing::error!(user_id = %user, error = %error, "api.backups.scheduled-failed");
                                }
                            }
                        }
                    }
                    Err(error) => tracing::warn!(error = %error, "api.backups.tick-failed"),
                }
            }
        });
        let service = Arc::clone(&self.backups);
        let db = self.db.clone();
        let storage = Arc::clone(&self.cleanup.backups);
        tokio::spawn(async move {
            let mut hourly = cleanup_interval();
            loop {
                hourly.tick().await;
                if !cleanup_matches(&db, storage.as_ref(), "backups").await {
                    continue;
                }
                log_cleanup(
                    "backups",
                    service.clean(SystemClock.now(), BACKUP_GRACE).await,
                );
            }
        });
    }
}

/// rsauth's variables, as Taskies hands them to it.
fn auth_vars(env: &Env) -> HashMap<String, String> {
    let mut vars = env.vars().clone();
    identify_mail_server(&mut vars);
    vars
}

/// Taskies' emailed code links identify the server that generated them even when the
/// browser's callback page is on a different origin.
fn identify_mail_server(vars: &mut HashMap<String, String>) {
    let Some(server) = vars
        .get("AUTH_PUBLIC_URL")
        .and_then(|value| url::Url::parse(value).ok())
    else {
        return;
    };
    let origin = server.origin().ascii_serialization();
    for key in ["AUTH_EMAIL_LINK_URL", "AUTH_PASSWORD_RECOVERY_URL"] {
        let Some(value) = vars.get_mut(key) else {
            continue;
        };
        if value
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
        {
            continue;
        }
        let Ok(mut link) = url::Url::parse(value) else {
            continue;
        };
        let fields: Vec<_> = link
            .query_pairs()
            .into_owned()
            .filter(|(name, _)| name != "server")
            .collect();
        link.query_pairs_mut()
            .clear()
            .extend_pairs(fields)
            .append_pair("server", &origin);
        *value = link.into();
    }
}

#[cfg(test)]
#[path = "../../tests/helpers/bootstrap.rs"]
mod tests;
