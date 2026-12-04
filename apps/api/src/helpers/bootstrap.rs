//! Composition root: parse configuration, install the logger, create the database pool, build
//! rsauth and the services, and build the app. Every entrypoint starts here.

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use rsauth::{AuthConfig, RsAuth};
use taskies_core::BoxError;
use taskies_database::{DbPool, Env, SqlxRecordRepository};
use taskies_logger::LoggerOptions;

use crate::config::AppConfig;
use crate::helpers::system::{RandomIds, SystemClock};
use crate::{AppDependencies, create_app};

/// How often expired sessions and stale sign-in failures are purged.
const PURGE_INTERVAL: Duration = Duration::from_secs(60 * 60);

pub struct ApiContext {
    pub config: AppConfig,
    pub app: Router,
    pub db: DbPool,
    pub auth: RsAuth,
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
        let app = create_app(AppDependencies {
            config: config.clone(),
            db: db.clone(),
            auth: auth.clone(),
            records: Arc::new(SqlxRecordRepository::new(db.clone())),
            clock: Arc::new(SystemClock),
            ids: Arc::new(RandomIds),
        });

        Ok(Self {
            config,
            app,
            db,
            auth,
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

    /// Releases resources. Call once the server has stopped accepting requests.
    pub async fn close(self) {
        taskies_database::close(&self.db).await;
    }
}
