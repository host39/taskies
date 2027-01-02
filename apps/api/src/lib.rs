//! HTTP adapter: builds the axum app from its dependencies.
//!
//! `src/bin/server.rs` gets its dependencies from [`helpers::bootstrap::ApiContext::create`], the
//! composition root. Route handlers never wire services themselves.

pub mod config;
pub mod helpers;
pub mod routes;

use std::fmt;
use std::sync::Arc;

use axum::Router;
use axum::middleware::from_fn;
use rsauth::RsAuth;
use taskies_core::shared::constants::time::HOUR;
use taskies_core::{
    AttachmentService, BackupService, BlobStore, Limits, Ports, RecordRepository, ShareRepository,
    SharingService, SyncService, UsageLimit,
};
use taskies_database::DbPool;
use taskies_middleware::{
    CorsOptions, catch_panics, client_name, cors, deadline, method_not_allowed, not_found,
    request_id, request_logger, security_headers,
};

use crate::helpers::groups::{ListWrites, PostgresListWrites};
use crate::helpers::vaults::AuthVaults;

pub use crate::config::{
    AndroidConfig, AppConfig, AppState, AttachmentConfig, BackupConfig, StorageConfig,
};

pub struct AppDependencies {
    pub config: AppConfig,
    pub db: DbPool,
    /// rsauth, built on the same pool: its routes are mounted at `/api/auth` and its guard sits in
    /// front of `/api/v1`.
    pub auth: RsAuth,
    pub records: Arc<dyn RecordRepository>,
    pub shares: Arc<dyn ShareRepository>,
    /// Attachment files (local disk in production, memory in tests).
    pub blobs: Arc<dyn BlobStore>,
    /// Server backups, built by [`backup_service`] on the same records and files.
    pub backups: Arc<BackupService>,
}

impl fmt::Debug for AppDependencies {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AppDependencies")
            .field("environment", &self.config.environment)
            .finish_non_exhaustive()
    }
}

/// The server backup service: backups of `records` and their attachment files (`blobs`),
/// written to `ports.files` (`BACKUP_DIR`) and encrypted to `BACKUP_KEY`.
pub fn backup_service(config: &AppConfig, ports: Ports) -> BackupService {
    let attachment_quota = config.attachments.quota;
    let config = &config.backups;
    BackupService::new(
        ports,
        config.key.as_ref().map(|key| key.expose().to_owned()),
        Limits {
            attachment_quota,
            keep: config.keep,
            storage: config.storage,
            interval: i64::try_from(config.interval.as_millis()).unwrap_or(i64::MAX),
        },
    )
}

pub fn create_app(dependencies: AppDependencies) -> Router {
    configured_app(dependencies, None)
}

fn configured_app(dependencies: AppDependencies, web: Option<helpers::web::Web>) -> Router {
    let list_writes = Arc::new(PostgresListWrites {
        auth: dependencies.auth.clone(),
        db: dependencies.db.clone(),
    });
    app_with_list_writes(dependencies, web, list_writes)
}

fn app_with_list_writes(
    dependencies: AppDependencies,
    web: Option<helpers::web::Web>,
    list_writes: Arc<dyn ListWrites>,
) -> Router {
    let AppDependencies {
        config,
        db,
        auth,
        records,
        shares,
        blobs,
        backups,
    } = dependencies;

    let cors_options = CorsOptions {
        allow_localhost: config.environment.is_local(),
        allowed_origins: config.cors_allowed_origins.clone(),
    };
    let attachments = Arc::new(AttachmentService::new(
        Arc::clone(&records),
        blobs,
        config.attachments.quota,
    ));
    let vaults = Arc::new(AuthVaults::new(auth.clone()));
    let sharing = Arc::new(SharingService::new(shares, vaults.clone()));
    let sync = Arc::new(SyncService::new(records).vaults(vaults));
    let requests = config
        .assistant
        .as_ref()
        .map_or(0, |assistant| assistant.requests);
    let state = AppState {
        answers: Arc::new(UsageLimit::new(requests, HOUR)),
        attachments,
        backups,
        config: Arc::new(config),
        db,
        auth: auth.clone(),
        sync,
        sharing,
        list_writes,
    };

    let (router, openapi) = routes::router(&auth).split_for_parts();

    #[cfg(feature = "docs")]
    let router = if state.config.environment.is_local() {
        router.merge(routes::docs::router(openapi))
    } else {
        router
    };
    #[cfg(not(feature = "docs"))]
    drop(openapi);

    // `layer` wraps everything added before it, so the last layer is the outermost. The request id
    // runs outside the auth router and the guard, which read it from the request header.
    let router = router
        .method_not_allowed_fallback(method_not_allowed)
        .fallback(not_found);
    let router = match web {
        Some(web) => web.mount(router),
        None => router,
    };
    router
        .layer(from_fn(deadline))
        .layer(catch_panics())
        .layer(from_fn(request_logger))
        .layer(from_fn(client_name))
        .layer(from_fn(request_id))
        .layer(from_fn(security_headers))
        .layer(cors(cors_options))
        .with_state(state)
}
