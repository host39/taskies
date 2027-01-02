//! Attachment files on the Taskies API (`docs/sync.md`, "Attachments"): upload, download,
//! delete, and the cleanup of files whose record is gone.
//!
//! The metadata is an ordinary synced record (`attachments`); a file can only be stored for a
//! live encrypted record of the same user. The server sees the sealed file's size and may
//! check its upload checksum, while its name and type stay inside the record.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use bytes::{Bytes, BytesMut};
use serde_json::Value;
use sha2::{Digest, Sha256};
use taskies_crypto::{is_sealed_file, sealed_size};
use taskies_domain::attachment::MAX_SIZE;
use uuid::Uuid;

use crate::domains::attachments::blobs::{Blob, BlobKey, BlobStore, StagedBlob, hex};
use crate::domains::attachments::cleanup::{CleanupPlan, CleanupReport, FileStatus, check_budget};
use crate::domains::sync::{Kind, RecordRepository, encrypted};
use crate::shared::errors::{DomainError, DomainResult};

/// Rule code of a file over the size limit (HTTP 413).
pub const TOO_LARGE: &str = "ATTACHMENT_TOO_LARGE";
/// Rule code of an upload that would pass the user's quota (HTTP 507).
pub const QUOTA_EXCEEDED: &str = "QUOTA_EXCEEDED";
/// Code of an invalid sealed file, size, or upload checksum (HTTP 400).
pub const CHECKSUM_MISMATCH: &str = "CHECKSUM_MISMATCH";

pub struct AttachmentService {
    records: Arc<dyn RecordRepository>,
    blobs: Arc<dyn BlobStore>,
    /// Bytes each user may store.
    quota: u64,
}

impl fmt::Debug for AttachmentService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AttachmentService")
            .field("quota", &self.quota)
            .finish_non_exhaustive()
    }
}

/// What the server knows of an attachment's file: next to nothing for an encrypted record
/// (`docs/e2ee.md`), whose name and type below are made up.
#[derive(Clone, Debug, PartialEq)]
pub struct FileInfo {
    pub name: String,
    pub mime_type: String,
}

/// The largest file an upload may have: one of [`MAX_SIZE`], encrypted.
pub fn max_upload() -> u64 {
    sealed_size(MAX_SIZE)
}

fn check_record(data: &Value) -> DomainResult<()> {
    if encrypted(data) {
        return Ok(());
    }
    Err(DomainError::new(
        "The attachment record must be encrypted.",
        "ENCRYPTION_REQUIRED",
    ))
}

/// What an upload stored.
#[derive(Clone, Debug, PartialEq)]
pub struct Uploaded {
    pub id: String,
    pub size: u64,
    pub sha256: String,
}

/// One transfer, with no database transaction held while the client is sending bytes.
pub struct Upload<'a> {
    service: &'a AttachmentService,
    key: BlobKey,
    id: String,
    expected: Option<u64>,
    used: u64,
    size: u64,
    digest: Sha256,
    header: Vec<u8>,
    staged: Option<Box<dyn StagedBlob>>,
    buffer: BytesMut,
}

impl fmt::Debug for Upload<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Upload")
            .field("size", &self.size)
            .finish_non_exhaustive()
    }
}

impl Upload<'_> {
    pub async fn write(&mut self, bytes: &[u8]) -> DomainResult<()> {
        let next = self.size.saturating_add(bytes.len() as u64);
        if next > max_upload() {
            return Err(too_large());
        }
        if self.expected.is_some_and(|expected| next > expected) {
            return Err(wrong_size());
        }
        check_quota(self.used, next, self.service.quota)?;
        if let Some(staged) = &mut self.staged {
            staged.write(bytes).await?;
        } else {
            self.buffer.extend_from_slice(bytes);
        }
        self.header.extend(bytes.iter().take(4 - self.header.len()));
        self.digest.update(bytes);
        self.size = next;
        Ok(())
    }

    pub async fn finish(self, checksum: Option<&str>) -> DomainResult<Uploaded> {
        self.service.publish(self, checksum).await
    }
}

fn wrong_size() -> DomainError {
    DomainError::new(
        "The file size does not match the announced upload.",
        CHECKSUM_MISMATCH,
    )
}

impl AttachmentService {
    pub fn new(records: Arc<dyn RecordRepository>, blobs: Arc<dyn BlobStore>, quota: u64) -> Self {
        Self {
            records,
            blobs,
            quota,
        }
    }

    /// The user's live attachment record, or `EntityNotFound`.
    async fn record(&self, user: Uuid, id: &str) -> DomainResult<FileInfo> {
        let record = self.records.find(user, Kind::Attachments, id).await?;
        let Some(data) = record.and_then(|record| record.data) else {
            return Err(DomainError::not_found("Attachment", id));
        };
        check_record(&data)?;
        Ok(FileInfo {
            name: format!("{id}.bin"),
            mime_type: "application/octet-stream".to_owned(),
        })
    }

    /// Stores a sealed file for a synced attachment record. It must match the upload checksum
    /// when the client supplies one and fit the user's quota.
    pub async fn upload(
        &self,
        user: Uuid,
        id: &str,
        bytes: Bytes,
        checksum: Option<&str>,
    ) -> DomainResult<Uploaded> {
        let mut upload = self
            .begin_upload(user, id, Some(bytes.len() as u64))
            .await?;
        upload.write(&bytes).await?;
        upload.finish(checksum).await
    }

    async fn usage(&self, key: &BlobKey) -> DomainResult<u64> {
        Ok(self
            .blobs
            .list(key.user)
            .await?
            .iter()
            .filter(|stored| &stored.key != key)
            .map(|stored| stored.size)
            .fold(0, u64::saturating_add))
    }

    pub async fn begin_upload(
        &self,
        user: Uuid,
        id: &str,
        declared: Option<u64>,
    ) -> DomainResult<Upload<'_>> {
        if declared.is_some_and(|size| size > max_upload()) {
            return Err(too_large());
        }
        self.record(user, id).await?;
        if declared.is_some_and(|size| size < sealed_size(0)) {
            return Err(wrong_size());
        }
        let key = BlobKey::new(user, id);
        let used = self.usage(&key).await?;
        let expected = declared;
        check_quota(used, expected.unwrap_or_else(|| sealed_size(0)), self.quota)?;
        let staged = self.blobs.stage(&key).await?;
        Ok(Upload {
            service: self,
            key,
            id: id.to_owned(),
            expected,
            used,
            size: 0,
            digest: Sha256::new(),
            header: Vec::new(),
            staged,
            buffer: BytesMut::new(),
        })
    }

    async fn publish(&self, upload: Upload<'_>, checksum: Option<&str>) -> DomainResult<Uploaded> {
        let Upload {
            key,
            id,
            size,
            expected,
            digest,
            header,
            staged,
            buffer,
            ..
        } = upload;
        if expected.is_some_and(|expected| expected != size) {
            return Err(wrong_size());
        }
        let user = key.user;
        let sha256 = hex(&digest.finalize());
        // The repository serializes this account across API processes. Recheck the
        // record under that lock and hold it through the store's atomic publication.
        let mut reservation = self.records.begin(user).await?;
        let data = reservation
            .lock(&[(Kind::Attachments, id.clone())])
            .await?
            .into_iter()
            .next()
            .and_then(|record| record.data)
            .ok_or_else(|| DomainError::not_found("Attachment", &id))?;
        check_record(&data)?;
        if !is_sealed_file(&header, size) {
            return Err(DomainError::new(
                "The file of an encrypted attachment must be encrypted. Update the app and upload it again.",
                CHECKSUM_MISMATCH,
            ));
        }
        if checksum.is_some_and(|claimed| !claimed.trim().eq_ignore_ascii_case(&sha256)) {
            return Err(mismatch());
        }
        check_quota(self.usage(&key).await?, size, self.quota)?;
        match staged {
            Some(file) => file.publish().await?,
            None => self.blobs.put(&key, buffer.freeze()).await?,
        }
        // No record mutations. Dropping also releases the lock on failure or cancellation.
        drop(reservation);
        Ok(Uploaded { id, size, sha256 })
    }

    /// The record and the stored file of one of the user's attachments.
    pub async fn download(&self, user: Uuid, id: &str) -> DomainResult<(FileInfo, Blob)> {
        let attachment = self.record(user, id).await?;
        let blob = self
            .blobs
            .get(&BlobKey::new(user, id))
            .await?
            .ok_or_else(|| DomainError::not_found("Attachment file", id))?;
        Ok((attachment, blob))
    }

    /// Deletes the user's file of an attachment; `EntityNotFound` when there is none.
    pub async fn delete(&self, user: Uuid, id: &str) -> DomainResult<()> {
        if self.blobs.delete(&BlobKey::new(user, id)).await? {
            Ok(())
        } else {
            Err(DomainError::not_found("Attachment file", id))
        }
    }

    pub async fn clean(&self, now: i64, grace: i64) -> DomainResult<CleanupReport> {
        let before = now.saturating_sub(grace).saturating_add(1);
        let mut report = CleanupReport::default();
        let mut planned = Vec::new();
        for user in self
            .blobs
            .users()
            .await?
            .into_iter()
            .filter(|user| !user.is_nil())
        {
            if let Some((seq, plan)) = report.collect(user, self.plan_cleanup(user, before).await) {
                planned.push((user, seq, plan));
            }
        }
        if let Err(error) = check_budget(planned.iter().map(|(_, _, plan)| plan)) {
            report.blocked = Some(error);
            return Ok(report);
        }

        for (user, seq, plan) in planned {
            let Some(temporary) = report.collect(user, self.blobs.clean_temporary(user).await)
            else {
                continue;
            };
            report.deleted += temporary;
            let result = self.delete_planned(user, seq, plan).await;
            if result
                .as_ref()
                .is_err_and(|error| error.code() == "ACCOUNT_BUSY")
            {
                continue;
            }
            if let Some(deleted) = report.collect(user, result) {
                report.deleted += deleted;
            }
        }
        Ok(report)
    }

    async fn plan_cleanup(&self, user: Uuid, before: i64) -> DomainResult<(i64, CleanupPlan)> {
        let seq = self.records.status(user).await?.seq;
        let indexed: HashMap<_, _> = self
            .records
            .attachment_cleanup_index(user)
            .await?
            .into_iter()
            .map(|(id, deleted)| (BlobKey::new(user, &id), deleted))
            .collect();
        let plan = CleanupPlan::load(self.blobs.as_ref(), user, before, |file| {
            match indexed.get(&file.key) {
                None => FileStatus::Orphan,
                Some(Some(deleted)) if *deleted < before && file.modified <= *deleted => {
                    FileStatus::Deleted
                }
                Some(_) => FileStatus::Protected,
            }
        })
        .await?;
        Ok((seq, plan))
    }

    /// Remove only this account's unreferenced files written strictly before a vault reset.
    pub async fn clean_before(&self, user: Uuid, before: i64) -> DomainResult<u64> {
        let seq = self.records.status(user).await?.seq;
        let live = self
            .records
            .ids(user, Kind::Attachments)
            .await?
            .iter()
            .map(|id| BlobKey::new(user, id))
            .collect();
        let plan = CleanupPlan::unindexed(self.blobs.as_ref(), user, before, &live).await?;
        self.delete_planned(user, seq, plan).await
    }

    async fn delete_planned(&self, user: Uuid, seq: i64, plan: CleanupPlan) -> DomainResult<u64> {
        if plan.files.is_empty() {
            return Ok(0);
        }
        let mut reservation = self.records.begin(user).await?;
        if reservation.generation().await? != seq {
            return Err(DomainError::business_rule(
                "The account changed during cleanup. Try again later.",
                "ACCOUNT_BUSY",
            ));
        }
        let deleted = plan.delete(self.blobs.as_ref()).await?;
        reservation.commit().await?;
        Ok(deleted)
    }
}

/// The caller holds the account lock from measuring the store until publication.
pub(crate) fn check_quota(used: u64, size: u64, quota: u64) -> DomainResult<()> {
    if used.checked_add(size).is_some_and(|total| total <= quota) {
        return Ok(());
    }
    Err(DomainError::business_rule(
        format!(
            "Your storage is full: {} MiB of {} MiB used. Delete attachments to make room.",
            used / (1024 * 1024),
            quota / (1024 * 1024)
        ),
        QUOTA_EXCEEDED,
    )
    .with_context("quota", quota)
    .with_context("used", used))
}

fn mismatch() -> DomainError {
    DomainError::new(
        "The file's SHA-256 does not match the upload checksum. Upload it again.",
        CHECKSUM_MISMATCH,
    )
}

fn too_large() -> DomainError {
    DomainError::business_rule(
        format!("The file is larger than {} MiB.", MAX_SIZE / (1024 * 1024)),
        TOO_LARGE,
    )
    .with_context("limit", MAX_SIZE)
}
