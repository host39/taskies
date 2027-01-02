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
pub use crate::domains::attachments::cleanup::CleanupReport;
pub use crate::domains::attachments::{
    AttachmentService, Blob, BlobKey, BlobStore, BlobStream, CHECKSUM_MISMATCH, FileInfo,
    QUOTA_EXCEEDED, StagedBlob, Stored, TOO_LARGE, Upload, Uploaded, max_upload,
};
pub use crate::domains::backups::{
    BACKUPS_OFF, BackupRepository, BackupService, Limits, Overview, Ports, Preview, RATE_LIMITED,
    Restored, Schedule, Settings, Snapshot, State, Trigger,
};
pub use crate::domains::sharing::{
    Access, INVITATION_PAGE, INVITE_LIMITED, Invitation, Joined, MAX_INVITATIONS, MAX_INVITED_AS,
    MAX_MEMBERS, MAX_SENDER_INVITATIONS, Member, NewMember, OpenInvitations, Role, Share,
    ShareRepository, SharingService, TOO_MANY_INVITATIONS, member_view,
};
pub use crate::domains::sync::{
    Accepted, Change, Kind, MAX_DATA, MAX_ID, MAX_PUSH, PULL_BYTES, PULL_LIMIT, RawData, Reason,
    Record, RecordRepository, RecordTransaction, Rejected, Status, SyncService, Synced, Vaults,
    Write, encrypted,
};
// Ports (interfaces implemented by adapters in other crates)
pub use crate::ports::clock::{Clock, IdSource};
pub use crate::ports::logger::LogLevel;
// Shared errors and types
pub use crate::shared::errors::{BoxError, Context, DomainError, DomainResult};
pub use crate::shared::types::Environment;
pub use crate::shared::usage::UsageLimit;
