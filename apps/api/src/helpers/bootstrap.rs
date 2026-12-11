//! Composition root: parse configuration, install the logger, create the database pool, build
//! rsauth and the services, and build the app. Every entrypoint starts here.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use rsauth::smtp::{SmtpConfig, SmtpMailer};
use rsauth::{AuthConfig, RsAuth};
use taskies_core::{AttachmentService, BackupService, BlobStore, BoxError, Clock, Ports};
use taskies_database::{DbPool, Env, SqlxBackupRepository, SqlxRecordRepository};
use taskies_logger::LoggerOptions;
use taskies_storage::{LocalBlobs, S3Blobs};

use crate::config::{AppConfig, StorageConfig};
use crate::helpers::system::SystemClock;
use crate::helpers::vaults::AuthVaults;
use crate::{AppDependencies, backup_service, create_app};

/// How often expired sessions and stale sign-in failures are purged.
const PURGE_INTERVAL: Duration = Duration::from_secs(60 * 60);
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
}

/// Installs rustls's aws-lc-rs provider, with the hybrid post-quantum key exchange
/// X25519MLKEM768 first, as the process default. The S3 and Postgres clients pass that provider
/// explicitly and rsauth's SMTP mailer (lettre) takes the default; with both ring (rsauth's key fetches) and
/// aws-lc-rs linked, a client built without one would otherwise panic. Does nothing when a
/// provider is already installed.
pub fn install_tls() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

impl ApiContext {
    /// Builds the context from the process environment. Must run inside a Tokio runtime, and the
    /// database must answer: rsauth checks the `auth` schema once at startup (run `migrate`
    /// first).
    pub async fn create() -> Result<Self, BoxError> {
        install_tls();
        let env = Env::load();
        let config = AppConfig::parse(&env)?;
        taskies_logger::init(LoggerOptions {
            environment: config.environment,
            level: config.log_level,
        })?;

        let db = taskies_database::create_pool(&config.db);
        // rsauth's SMTP mailer (`AUTH_SMTP_*`) sends email sign-in codes, password recovery,
        // and signup approval mail; rsauth fails to start without one while those are on.
        let vars = auth_vars(&env);
        let mut builder = RsAuth::builder()
            .pool(db.clone())
            .config(AuthConfig::parse(&vars)?);
        if let Some(smtp) = SmtpConfig::parse(&vars)? {
            builder = builder.mailer(Arc::new(SmtpMailer::start(&smtp).await?));
        }
        let auth = builder.build().await?;
        if auth.vault().is_none() {
            return Err("api.config.invalid AUTH_VAULT must be on: end-to-end encryption keeps its keys in the vault".into());
        }
        let records = Arc::new(SqlxRecordRepository::new(db.clone()));
        let blobs = store(&config.attachments.storage, "attachments")?;
        // The cleanup job works on the same records and files as the routes.
        let attachments = Arc::new(AttachmentService::new(
            records.clone(),
            blobs.clone(),
            config.attachments.quota,
        ));
        if config.backups.key.is_none() {
            tracing::info!("api.backups.off");
        }
        let backups = Arc::new(backup_service(
            &config.backups,
            Ports {
                records: records.clone(),
                blobs: blobs.clone(),
                files: store(&config.backups.files, "backups")?,
                repository: Arc::new(SqlxBackupRepository::new(db.clone())),
                vaults: Arc::new(AuthVaults::new(auth.clone())),
            },
        ));
        let app = create_app(AppDependencies {
            config: config.clone(),
            db: db.clone(),
            auth: auth.clone(),
            records,
            blobs,
            backups: backups.clone(),
        });

        Ok(Self {
            config,
            app,
            db,
            auth,
            attachments,
            backups,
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

    /// Takes the scheduled backups that are due, every minute, and deletes backup files no
    /// backup lists every hour. For long-running servers; does nothing while backups are off.
    pub fn back_up_on_schedule(&self) {
        if !self.backups.enabled() {
            return;
        }
        let service = Arc::clone(&self.backups);
        tokio::spawn(async move {
            let mut minutely = tokio::time::interval(BACKUP_INTERVAL);
            loop {
                minutely.tick().await;
                match service.tick(SystemClock.now()).await {
                    Ok(results) => {
                        for (user, result) in results {
                            match result {
                                Ok(snapshot) => {
                                    tracing::info!(user_id = %user, backup = %snapshot.id, "api.backups.scheduled")
                                }
                                Err(error) => {
                                    tracing::error!(user_id = %user, error = %error, "api.backups.scheduled-failed")
                                }
                            }
                        }
                    }
                    Err(error) => tracing::warn!(error = %error, "api.backups.tick-failed"),
                }
            }
        });
        let service = Arc::clone(&self.backups);
        tokio::spawn(async move {
            let mut hourly = tokio::time::interval(CLEAN_INTERVAL);
            loop {
                hourly.tick().await;
                match service.clean(SystemClock.now(), BACKUP_GRACE).await {
                    Ok(0) => {}
                    Ok(deleted) => tracing::info!(deleted, "api.backups.cleaned"),
                    Err(error) => tracing::warn!(error = %error, "api.backups.clean-failed"),
                }
            }
        });
    }

    /// Releases resources. Call once the server has stopped accepting requests.
    pub async fn close(self) {
        taskies_database::close(&self.db).await;
    }
}

/// rsauth's variables, with the key vault on unless `AUTH_VAULT` says otherwise: end-to-end
/// encryption keeps its keys there (`docs/e2ee.md`).
/// The blob store `config` names; `files` (`attachments` or `backups`) goes to the log.
fn store(config: &StorageConfig, files: &'static str) -> Result<Arc<dyn BlobStore>, BoxError> {
    Ok(match config {
        StorageConfig::Local(dir) => Arc::new(LocalBlobs::new(dir.clone())),
        StorageConfig::S3(s3) => {
            tracing::info!(
                files,
                endpoint = %s3.endpoint,
                bucket = %s3.bucket,
                "api.storage.s3"
            );
            Arc::new(S3Blobs::new(s3)?)
        }
    })
}

fn auth_vars(env: &Env) -> HashMap<String, String> {
    let mut vars = env.vars().clone();
    vars.entry("AUTH_VAULT".to_owned())
        .or_insert_with(|| "true".to_owned());
    vars
}

#[cfg(test)]
mod tests {
    use rustls::{ClientConfig, NamedGroup, RootCertStore};

    use super::*;

    /// This binary links rustls with both ring and aws-lc-rs, where `ClientConfig::builder()`
    /// panics without a process default. After `install_tls` it builds on aws-lc-rs with the
    /// hybrid post-quantum group first.
    #[test]
    fn installs_post_quantum_tls() {
        install_tls();
        let config = ClientConfig::builder()
            .with_root_certificates(RootCertStore::empty())
            .with_no_client_auth();
        let groups: Vec<NamedGroup> = config
            .crypto_provider()
            .kx_groups
            .iter()
            .map(|group| group.name())
            .collect();
        assert_eq!(groups.first(), Some(&NamedGroup::X25519MLKEM768));
        assert!(groups.contains(&NamedGroup::X25519), "classical fallback");
    }
}
