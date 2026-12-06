//! Domain layer: entities, services, repository ports, and shared errors.
//!
//! Business domains live under `src/domains/<name>/` and are re-exported here.
//! See `docs/adr/001-domain-driven-design.md` for the layout and workflow.
//!
//! This crate must not depend on HTTP, database, or logging implementations.

pub mod domains;
pub mod ports;
pub mod shared;
#[cfg(any(test, feature = "testing"))]
pub mod testing;

// Domains
pub use crate::domains::attachments::{
    AttachmentService, Blob, BlobKey, BlobStore, BlobStream, CHECKSUM_MISMATCH, FileInfo,
    QUOTA_EXCEEDED, Stored, TOO_LARGE, Uploaded,
};
pub use crate::domains::mcp::{ENCRYPTED, ENCRYPTED_CODE, McpService, Tool, ToolOutput, tools};
pub use crate::domains::sync::{
    Accepted, Change, ENCRYPTION_OFF, ENCRYPTION_ON, KEYRING, Kind, MAX_DATA, MAX_ID, MAX_PUSH,
    PULL_LIMIT, Reason, Record, RecordRepository, RecordTransaction, Rejected, Status, SyncService,
    Synced, Vaults, Write,
};
// Ports (interfaces implemented by adapters in other crates)
pub use crate::ports::clock::{Clock, IdSource};
pub use crate::ports::logger::LogLevel;
// Shared errors and types
pub use crate::shared::constants::{DEFAULT_PAGE_OFFSET, DEFAULT_PAGE_SIZE};
pub use crate::shared::errors::{BoxError, Context, DomainError, DomainResult};
pub use crate::shared::types::{
    Environment, PaginatedResult, PaginationOptions, SortDirection, SortOptions,
};
