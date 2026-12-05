//! Composition root: parse configuration, install the logger, create the database pool, build
//! rsauth and the services, and build the app. Every entrypoint starts here.

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use rsauth::{AuthConfig, RsAuth};
use taskies_core::{AttachmentService, BoxError, Clock};
use taskies_database::{DbPool, Env, SqlxRecordRepository};
use taskies_logger::LoggerOptions;
use taskies_storage::LocalBlobs;

use crate::config::AppConfig;
use crate::helpers::system::{RandomIds, SystemClock};
use crate::{AppDependencies, create_app};

/// How often expired sessions and stale sign-in failures are purged.
const PURGE_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// How often attachment files whose record is gone are deleted.
const CLEAN_INTERVAL: Duration = Duration::from_secs(60 * 60);

pub struct ApiContext {
    pub config: AppConfig,
    pub app: Router,
    pub db: DbPool,
    pub auth: RsAuth,
    /// Attachments on the same storage as the app, for the cleanup job.
    pub attachments: Arc<AttachmentService>,
}

impl ApiContext {
    /// Builds the context from the process environment. Must run inside a Tokio runtime, and the
    /// database must answer: rsauth checks the `auth` schema once at startup (run `migrate`
    /// first).
    pub async fn create() -> Result<Self, BoxError> {
        let env = Env::load();
        let config = AppConfig::parse(&env)?;
        taskies_logger::init(LoggerOptions {
            environment: config.environment,
            level: config.log_level,
        })?;

        let db = taskies_database::create_pool(&config.db);
        let auth = RsAuth::builder()
            .pool(db.clone())
            .config(AuthConfig::parse(env.vars())?)
            .build()
            .await?;
        let records = Arc::new(SqlxRecordRepository::new(db.clone()));
        let blobs = Arc::new(LocalBlobs::new(config.attachments.dir.clone()));
        // The cleanup job works on the same records and files as the routes.
        let attachments = Arc::new(AttachmentService::new(
            records.clone(),
            blobs.clone(),
            config.attachments.quota,
        ));
        let app = create_app(AppDependencies {
            config: config.clone(),
            db: db.clone(),
            auth: auth.clone(),
            records,
            blobs,
            clock: Arc::new(SystemClock),
            ids: Arc::new(RandomIds),
        });

        Ok(Self {
            config,
            app,
            db,
            auth,
            attachments,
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

    /// Deletes attachment files whose record is deleted or missing, every hour, once they are
    /// older than `ATTACHMENTS_GRACE_HOURS`. For long-running servers.
    pub fn clean_hourly(&self) {
        let service = Arc::clone(&self.attachments);
        let grace = i64::try_from(self.config.attachments.grace.as_millis()).unwrap_or(i64::MAX);
        tokio::spawn(async move {
            let mut hourly = tokio::time::interval(CLEAN_INTERVAL);
            loop {
                hourly.tick().await;
                match service.clean(SystemClock.now(), grace).await {
                    Ok(0) => {}
                    Ok(deleted) => tracing::info!(deleted, "api.attachments.cleaned"),
                    Err(error) => tracing::warn!(error = %error, "api.attachments.clean-failed"),
                }
            }
        });
    }

    /// Releases resources. Call once the server has stopped accepting requests.
    pub async fn close(self) {
        taskies_database::close(&self.db).await;
    }
}
