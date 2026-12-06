//! HTTP adapter: builds the axum app from its dependencies.
//!
//! Entrypoints live in `src/bin/` (`server` by default, `lambda` behind the `lambda` feature) and
//! get their dependencies from [`helpers::bootstrap::ApiContext::create`], the composition root.
//! Route handlers never wire services themselves.

pub mod config;
pub mod helpers;
pub mod routes;

use std::sync::Arc;

use axum::Router;
use axum::middleware::from_fn;
use rsauth::RsAuth;
use taskies_core::{
    AttachmentService, BlobStore, Clock, IdSource, McpService, RecordRepository, SyncService,
};
use taskies_database::DbPool;
use taskies_middleware::{CorsOptions, cors, not_found, request_id, request_logger};

use crate::helpers::vaults::AuthVaults;

pub use crate::config::{AppConfig, AppState, AttachmentConfig, StorageConfig};

pub struct AppDependencies {
    pub config: AppConfig,
    pub db: DbPool,
    /// rsauth, built on the same pool: its routes are mounted at `/api/auth` and its guard sits in
    /// front of `/api/v1`.
    pub auth: RsAuth,
    pub records: Arc<dyn RecordRepository>,
    /// Attachment files (local disk in production, memory in tests).
    pub blobs: Arc<dyn BlobStore>,
    /// The time and new ids for the MCP tools.
    pub clock: Arc<dyn Clock>,
    pub ids: Arc<dyn IdSource>,
}

pub fn create_app(dependencies: AppDependencies) -> Router {
    let AppDependencies {
        config,
        db,
        auth,
        records,
        blobs,
        clock,
        ids,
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
    let sync = Arc::new(SyncService::new(records).vaults(Arc::new(AuthVaults::new(auth.clone()))));
    let state = AppState {
        attachments,
        config: Arc::new(config),
        db,
        mcp: Arc::new(McpService::new(Arc::clone(&sync), clock, ids)),
        sync,
    };

    let (router, openapi) = routes::router(&auth).split_for_parts();

    // `layer` wraps everything added before it, so the last layer is the outermost. The request id
    // runs outside the auth router and the guard, which read it from the request header.
    router
        .merge(routes::docs::router(openapi))
        .fallback(not_found)
        .layer(from_fn(request_logger))
        .layer(from_fn(request_id))
        .layer(cors(cors_options))
        .with_state(state)
}
