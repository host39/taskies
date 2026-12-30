//! Transport contracts: request and response DTOs shared by the API and the web app.
//!
//! - The API serializes these types and documents them in OpenAPI (`utoipa::ToSchema`).
//! - `cargo test -p taskies-contracts` exports TypeScript bindings to `ts/generated/`, which the
//!   Zod schemas in `ts/index.ts` must satisfy. Run `make contracts` after changing a type.
//!
//! JSON fields are camelCase on the wire. This crate must not depend on core, database, or
//! HTTP framework crates.

pub mod attachments;
pub mod backups;
pub mod envelopes;
pub mod error;
pub mod health;
pub mod sharing;
pub mod sync;

pub use crate::attachments::{CHECKSUM_HEADER, UploadedAttachment};
pub use crate::backups::{
    BackupInfo, BackupOverview, BackupPreview, BackupSettings, RestoreRequest, RestoreResult,
};
pub use crate::envelopes::{DetailsResponse, ListResponse};
pub use crate::error::ErrorResponse;
pub use crate::health::{HealthResponse, ReadyResponse, RootResponse};
pub use crate::sharing::{
    AbsentListMembers, CleanListKeysRequest, FindPersonRequest, FoundPerson, InviteMemberRequest,
    InvitedMember, ListInvitation, ListMember, MemberRoleRequest, RemoveMemberRequest,
    RemovedMember, SavedKeys, SharedList,
};
pub use crate::sync::{
    AcceptedChange, ClearRecordsRequest, PairedDeletionTarget, PairedLabelRequest,
    PairedPlanningFields, PairedTaskCompletion, PairedTaskCreate, PairedTaskDelete, PairedTaskLink,
    PairedTaskNotes, PairedTaskPlanning, PairedTaskTitle, PairedTimeEntry, PairedTimeRequest,
    PairedTimeSnapshot, PushChange, RecordVersion, RejectedChange, RetireProjectRequest,
    SyncRecord, SyncRequest, SyncResponse, SyncStatus,
};
