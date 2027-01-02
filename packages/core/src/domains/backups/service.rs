//! The server backup use cases: settings, "Back up now", scheduled runs, preview, restore,
//! retention, and the cleanup of files whose backup is gone.

use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::future::poll_fn;
use std::io;
use std::sync::Arc;

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use taskies_backup::export::export_snapshot;
use taskies_backup::import::{
    ARCHIVE_LIMIT, Backup, COUNT_LIMIT, DATA_LIMIT, TOTAL_LIMIT, open_snapshot,
};
use taskies_backup::{Attachment, BackupError};
use taskies_crypto::VaultStatus;
use uuid::Uuid;

use crate::domains::attachments::cleanup::{CleanupPlan, CleanupReport, check_budget};
use crate::domains::attachments::service::check_quota;
use crate::domains::attachments::{BlobKey, BlobStore, BlobStream};
use crate::domains::backups::entities::{
    Limits, Overview, Preview, Restored, Settings, Snapshot, State, Trigger,
};
use crate::domains::backups::jobs::{Jobs, RATE_LIMITED};
use crate::domains::backups::repository::BackupRepository;
use crate::domains::sync::{
    Change, Kind, PULL_LIMIT, Record, RecordRepository, RecordTransaction, Vaults, Write, encrypted,
};
use crate::shared::errors::{DomainError, DomainResult};

/// Rule code when the operator has not configured server backups (HTTP 503).
pub const BACKUPS_OFF: &str = "BACKUPS_OFF";

/// Server snapshots always contain this collection, including for an empty account.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Archive {
    sealed: Vec<ArchivedRecord>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArchivedRecord {
    id: String,
    kind: Kind,
    record: String,
    updated_at: i64,
    data: Value,
}

struct Restore {
    source: Uuid,
    vault: VaultStatus,
    records: BTreeMap<(Kind, String), Value>,
    files: Vec<(BlobKey, Vec<u8>)>,
}

/// Scheduled backups one tick takes at most; the rest wait for the next tick.
const TICK_LIMIT: usize = 20;
/// What the settings page says when a backup failed for a reason only the server log shows.
const FAILED: &str = "The backup could not be written. The server log has the details.";

pub struct BackupService {
    jobs: Jobs,
    records: Arc<dyn RecordRepository>,
    /// Attachment files.
    blobs: Arc<dyn BlobStore>,
    /// Backup files, apart from attachments.
    files: Arc<dyn BlobStore>,
    repository: Arc<dyn BackupRepository>,
    vaults: Arc<dyn Vaults>,
    /// The operator's age secret key (`BACKUP_KEY`); `None` turns server backups off.
    key: Option<String>,
    limits: Limits,
}

impl fmt::Debug for BackupService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("BackupService")
            .field("enabled", &self.key.is_some())
            .finish_non_exhaustive()
    }
}

/// The ports a [`BackupService`] works on.
pub struct Ports {
    pub records: Arc<dyn RecordRepository>,
    pub blobs: Arc<dyn BlobStore>,
    pub files: Arc<dyn BlobStore>,
    pub repository: Arc<dyn BackupRepository>,
    pub vaults: Arc<dyn Vaults>,
}

impl fmt::Debug for Ports {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Ports").finish_non_exhaustive()
    }
}

impl BackupService {
    pub fn new(ports: Ports, key: Option<String>, limits: Limits) -> Self {
        Self {
            jobs: Jobs::default(),
            records: ports.records,
            blobs: ports.blobs,
            files: ports.files,
            repository: ports.repository,
            vaults: ports.vaults,
            key,
            limits,
        }
    }

    /// True when the operator configured a backup key.
    pub fn enabled(&self) -> bool {
        self.key.is_some()
    }

    fn key(&self) -> DomainResult<&str> {
        self.key.as_deref().ok_or_else(|| {
            DomainError::business_rule("Server backups are not set up on this server.", BACKUPS_OFF)
        })
    }

    fn defaults(&self) -> Settings {
        Settings::default_with(self.limits.keep.min(7))
    }

    async fn state(&self, user: Uuid) -> DomainResult<State> {
        Ok(self.repository.state(user).await?.unwrap_or_else(|| State {
            settings: self.defaults(),
            next_at: None,
            failed_at: None,
            error: None,
        }))
    }

    /// Settings, schedule state, and the user's backups, newest first.
    pub async fn overview(&self, user: Uuid) -> DomainResult<Overview> {
        Ok(Overview {
            state: self.state(user).await?,
            snapshots: self.repository.list(user).await?,
            limits: self.limits,
        })
    }

    /// Saves the settings and plans the next scheduled run after `now`.
    pub async fn configure(&self, user: Uuid, settings: Settings, now: i64) -> DomainResult<State> {
        self.key()?;
        settings.check(self.limits.keep)?;
        self.vault(user).await?;
        let _job = self.jobs.start(user, now)?;
        let next_at = settings.next(now);
        self.repository.save(user, &settings, next_at).await?;
        self.prune(user, settings.keep, &[]).await?;
        self.state(user).await
    }

    /// "Back up now": at most one per [`Limits::interval`].
    pub async fn run(&self, user: Uuid, now: i64) -> DomainResult<Snapshot> {
        self.key()?;
        let job = self.jobs.start(user, now)?;
        let snapshots = self.repository.list(user).await?;
        if !job
            .recent(&snapshots, Trigger::Manual, now, self.limits.interval)
            .is_empty()
        {
            let minutes = (self.limits.interval / 60_000).max(1);
            return Err(DomainError::business_rule(
                format!("A backup was taken in the last {minutes} minutes. Try again later."),
                RATE_LIMITED,
            ));
        }
        let _turn = job.turn(now)?;
        let state = self.repository.state(user).await?;
        let result = self.take(user, Trigger::Manual, now).await;
        if let Ok(snapshot) = &result {
            job.finished(snapshot, self.limits.interval);
        }
        if let Some(state) = state {
            let failure = result.as_ref().err().map(|error| (now, reason(error)));
            self.repository.finish(user, state.next_at, failure).await?;
        }
        result
    }

    /// Takes the scheduled backups that are due at `now`. Each runs once however many slots
    /// were missed; a failure is kept for the settings page and retried at the next slot.
    /// Returns each user's result, for the caller to log.
    pub async fn tick(&self, now: i64) -> DomainResult<Vec<(Uuid, DomainResult<Snapshot>)>> {
        if self.key.is_none() {
            return Ok(Vec::new());
        }
        let mut results = Vec::new();
        for (user, settings) in self.repository.due(now, TICK_LIMIT).await? {
            let Ok(job) = self.jobs.start(user, now) else {
                continue;
            };
            let Ok(_turn) = job.turn(now) else {
                continue;
            };
            let result = self.take(user, Trigger::Scheduled, now).await;
            let failure = result.as_ref().err().map(|error| (now, reason(error)));
            self.repository
                .finish(user, settings.next(now), failure)
                .await?;
            results.push((user, result));
        }
        Ok(results)
    }

    /// One backup of the user's records and attachment files, read in one statement so sync
    /// is never blocked, written to the backup storage, then pruned to the retention count.
    async fn take(&self, user: Uuid, trigger: Trigger, now: i64) -> DomainResult<Snapshot> {
        let vault = self.vault(user).await?;
        let records = self.live_records(user).await?;
        let snapshot = self.store(user, trigger, now, records, &vault).await?;
        let keep = self.state(user).await?.settings.keep;
        self.prune(user, keep, &[]).await?;
        Ok(snapshot)
    }

    /// A restore stages its undo copy here, deferring all retention until commit.
    async fn store(
        &self,
        user: Uuid,
        trigger: Trigger,
        now: i64,
        records: Vec<Record>,
        vault: &VaultStatus,
    ) -> DomainResult<Snapshot> {
        let key = self.key()?;
        let public = taskies_backup::recipient(key).ok_or_else(|| {
            DomainError::internal("core.backups.key.invalid", "BACKUP_KEY is not an age key")
        })?;
        let mut counts: BTreeMap<String, u64> = BTreeMap::new();
        let mut sealed = Vec::with_capacity(records.len());
        for record in records {
            let Some(data) = record.data else {
                continue;
            };
            let data = checked(record.kind, &record.id, record.updated_at, data)?;
            *counts.entry(record.kind.as_str().to_owned()).or_default() += 1;
            sealed.push(ArchivedRecord {
                id: format!("{}:{}", record.kind, record.id),
                kind: record.kind,
                record: record.id,
                updated_at: record.updated_at,
                data,
            });
        }
        let files = self.attachments(user, &sealed).await?;
        let archive = serde_json::to_value(Archive { sealed })
            .map_err(|error| DomainError::internal("core.backups.encode.failed", error))?;
        let zip =
            export_snapshot(archive, &files, env!("CARGO_PKG_VERSION"), now).map_err(|error| {
                match error {
                    BackupError::TooLarge => too_large(),
                    error => DomainError::internal("core.backups.export.failed", error),
                }
            })?;
        drop(files);
        let bytes = taskies_backup::seal(&zip, &public)
            .map_err(|error| DomainError::internal("core.backups.seal.failed", error))?;
        drop(zip);

        let snapshot = Snapshot {
            id: Uuid::new_v4(),
            created_at: now,
            size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
            counts,
            kid: Some(vault.kid.as_str().to_owned()),
            trigger,
        };
        self.files
            .put(&file_key(user, snapshot.id), Bytes::from(bytes))
            .await?;
        if let Err(error) = self.check_vault(user, vault).await {
            self.files.delete(&file_key(user, snapshot.id)).await?;
            return Err(error);
        }
        self.repository.add(user, &snapshot).await?;
        // A reset may have removed the vault and created a new one during the insert.
        if let Err(error) = self.check_vault(user, vault).await {
            self.discard(user, snapshot.id).await?;
            return Err(error);
        }
        Ok(snapshot)
    }

    async fn vault(&self, user: Uuid) -> DomainResult<VaultStatus> {
        self.vaults
            .status(user)
            .await?
            .ok_or_else(encryption_pending)
    }

    async fn check_vault(&self, user: Uuid, expected: &VaultStatus) -> DomainResult<()> {
        if self.vaults.status(user).await?.as_ref() != Some(expected) {
            return Err(account_changed());
        }
        Ok(())
    }

    /// The index goes first. A file left behind can be collected by the cleanup job.
    async fn discard(&self, user: Uuid, id: Uuid) -> DomainResult<()> {
        self.repository.remove(user, id).await?;
        self.files.delete(&file_key(user, id)).await?;
        Ok(())
    }

    /// An account that no archive can hold stops here, before it fills the memory.
    async fn live_records(&self, user: Uuid) -> DomainResult<Vec<Record>> {
        self.records
            .snapshot(user, DATA_LIMIT)
            .await?
            .ok_or_else(too_large)
    }

    /// The same for its files.
    async fn attachments(
        &self,
        user: Uuid,
        rows: &[ArchivedRecord],
    ) -> DomainResult<Vec<Attachment>> {
        let rows: Vec<_> = rows
            .iter()
            .filter(|row| row.kind == Kind::Attachments)
            .collect();
        if rows.len() > COUNT_LIMIT {
            return Err(too_large());
        }
        let mut size = 0_u64;
        let mut files = Vec::new();
        for row in rows {
            let Some(file) = self.file(user, &row.record).await? else {
                continue;
            };
            size = size.saturating_add(file.bytes.len() as u64);
            if size > TOTAL_LIMIT {
                return Err(too_large());
            }
            files.push(file);
        }
        Ok(files)
    }

    /// A device may have synced attachment metadata before uploading the file.
    async fn file(&self, user: Uuid, id: &str) -> DomainResult<Option<Attachment>> {
        let key = BlobKey::new(user, id);
        let Some(blob) = self.blobs.get(&key).await? else {
            return Ok(None);
        };
        let bytes = read_bounded(blob.body, crate::domains::attachments::max_upload())
            .await
            .map_err(|error| DomainError::internal("core.backups.attachment.read.failed", error))?;
        check_file(&bytes)?;
        Ok(Some(Attachment {
            id: key.name().to_owned(),
            name: format!("{}.bin", key.name()),
            mime_type: "application/octet-stream".to_owned(),
            bytes,
        }))
    }

    /// Deletes the oldest backups past `keep` or past the storage limit. The newest is never
    /// deleted.
    async fn prune(&self, user: Uuid, keep: u16, protected: &[Uuid]) -> DomainResult<()> {
        let mut total: u64 = 0;
        let mut snapshots = self.repository.list(user).await?;
        // Count both the source and undo against retention, even when they exceed it.
        snapshots.sort_by_key(|snapshot| !protected.contains(&snapshot.id));
        for (position, snapshot) in snapshots.into_iter().enumerate() {
            total = total.saturating_add(snapshot.size);
            if position == 0 || protected.contains(&snapshot.id) {
                continue;
            }
            if position >= usize::from(keep) || total > self.limits.storage {
                self.discard(user, snapshot.id).await?;
            }
        }
        Ok(())
    }

    async fn find(&self, user: Uuid, id: Uuid) -> DomainResult<Snapshot> {
        self.repository
            .list(user)
            .await?
            .into_iter()
            .find(|snapshot| snapshot.id == id)
            .ok_or_else(|| DomainError::not_found("Backup", id.to_string()))
    }

    /// What a restore of the backup would bring back, and whether the encryption key changed
    /// since it was taken.
    pub async fn preview(&self, user: Uuid, id: Uuid) -> DomainResult<Preview> {
        let snapshot = self.find(user, id).await?;
        let status = self.records.status(user).await?;
        let kid = Some(self.vault(user).await?.kid.as_str().to_owned());
        Ok(Preview {
            key_changed: snapshot.kid != kid,
            current: status
                .counts
                .into_iter()
                .map(|(kind, count)| (kind.as_str().to_owned(), u64::try_from(count).unwrap_or(0)))
                .collect(),
            kid,
            snapshot,
        })
    }

    /// Returns the account to exactly the backup's version (replace, not merge). The current
    /// state is backed up first, so the restore can be undone. Records that differ get new
    /// `seq` values and records the backup lacks are deleted, all in one transaction, so every
    /// device syncs to the restored state. Encrypted records come back
    /// under the key of their time; the devices encrypt them under the current one.
    pub async fn restore(&self, user: Uuid, id: Uuid, now: i64) -> DomainResult<Restored> {
        let key = self.key()?;
        let job = self.jobs.start(user, now)?;
        let vault = self.vault(user).await?;
        let snapshots = self.repository.list(user).await?;
        if !snapshots.iter().any(|snapshot| snapshot.id == id) {
            return Err(DomainError::not_found("Backup", id.to_string()));
        }
        let recent = job.recent(&snapshots, Trigger::Restore, now, self.limits.interval);
        // Allow one immediate Undo. Its own undo and the source then both count.
        if !recent.is_empty() && recent != [id] {
            return Err(DomainError::business_rule(
                "A backup was restored recently. Try again later.",
                RATE_LIMITED,
            ));
        }
        let _turn = job.turn(now)?;
        let keep = self.state(user).await?.settings.keep;
        let blob = self
            .files
            .get(&file_key(user, id))
            .await?
            .ok_or_else(|| DomainError::not_found("Backup", id.to_string()))?;
        let bytes = read_bounded(blob.body, ARCHIVE_LIMIT)
            .await
            .map_err(|error| DomainError::internal("core.backups.read.failed", error))?;
        let zip = taskies_backup::unseal(&bytes, key)
            .map_err(|error| DomainError::internal("core.backups.unseal.failed", error))?;
        drop(bytes);
        let (Backup { attachments, .. }, raw) = open_snapshot(&zip)
            .map_err(|error| DomainError::internal("core.backups.open.failed", error))?;
        drop(zip);
        let restore = Restore::parse(user, id, vault, raw, attachments)?;

        let records = self.live_records(user).await?;
        let revisions = records.iter().map(|record| record.seq).collect();
        let undo = self
            .store(user, Trigger::Restore, now, records, &restore.vault)
            .await?;
        let (transaction, written, deleted) =
            match self.prepare(user, restore, revisions, now).await {
                Ok(prepared) => prepared,
                Err(error) => {
                    // No commit attempted. Remove only this provisional copy, row first.
                    self.discard(user, undo.id).await?;
                    return Err(error);
                }
            };
        // A commit error can be ambiguous. Keep both copies for recovery in that case.
        transaction.commit().await?;
        job.finished(&undo, self.limits.interval);
        // Cleanup cannot roll back a committed restore. The next run retries retention.
        let _ = self.prune(user, keep, &[id, undo.id]).await;
        Ok(Restored {
            undo,
            written: u64::try_from(written).unwrap_or(u64::MAX),
            deleted: u64::try_from(deleted).unwrap_or(u64::MAX),
        })
    }

    /// Account for all missing files before publishing any of them. Use the same
    /// reservation as uploads, including when the API runs on several hosts.
    async fn restore_files(&self, user: Uuid, restore: &mut Restore) -> DomainResult<()> {
        let mut reservation = self.records.begin(user).await?;
        if !reservation.lock_backup(restore.source).await? {
            return Err(account_changed());
        }
        let stored = self.blobs.list(user).await?;
        let used = stored
            .iter()
            .map(|file| file.size)
            .fold(0, u64::saturating_add);
        let keys: HashSet<_> = stored.into_iter().map(|file| file.key).collect();
        // Reusing an existing file must not make previously unreferenced plaintext visible.
        for (kind, id) in restore.records.keys() {
            if *kind == Kind::Attachments && keys.contains(&BlobKey::new(user, id)) {
                self.file(user, id).await?;
            }
        }
        let mut missing = Vec::new();
        let mut extra = 0_u64;
        for (key, bytes) in restore.files.drain(..) {
            if !keys.contains(&key) {
                extra = extra.saturating_add(bytes.len() as u64);
                missing.push((key, bytes));
            }
        }
        if !missing.is_empty() {
            check_quota(used, extra, self.limits.attachment_quota)?;
        }
        for (key, bytes) in missing {
            self.blobs.put(&key, Bytes::from(bytes)).await?;
        }
        drop(reservation);
        Ok(())
    }

    async fn prepare(
        &self,
        user: Uuid,
        mut restore: Restore,
        mut revisions: HashSet<i64>,
        now: i64,
    ) -> DomainResult<(Box<dyn RecordTransaction>, usize, usize)> {
        if restore
            .records
            .keys()
            .any(|(kind, _)| *kind == Kind::Attachments)
        {
            self.restore_files(user, &mut restore).await?;
        }
        // Read RSAuth outside the records transaction so a pool with one connection works.
        self.check_vault(user, &restore.vault).await?;
        let mut transaction = self.records.begin_restore(user).await?;
        if !transaction.lock_backup(restore.source).await? {
            return Err(account_changed());
        }
        // The undo snapshot did not hold the sync lock. Each write gets a unique
        // sequence, so a changed set of live sequences means the undo is stale.
        let mut current = BTreeMap::new();
        let mut after = 0;
        loop {
            let page = transaction.pull(after, &[], PULL_LIMIT).await?;
            let Some(last) = page.last() else {
                break;
            };
            after = last.seq;
            for record in page {
                if let Some(data) = record.data {
                    if !revisions.remove(&record.seq) {
                        return Err(account_changed());
                    }
                    current.insert((record.kind, record.id), data);
                }
            }
        }
        if !revisions.is_empty() {
            return Err(account_changed());
        }
        let mut writes = Vec::new();
        for (key, data) in restore.records {
            if current.remove(&key).as_ref() != Some(&data) {
                writes.push(Write {
                    kind: key.0,
                    id: key.1,
                    data: Some(data),
                    updated_at: now,
                });
            }
        }
        let written = writes.len();
        for (kind, id) in current.into_keys() {
            writes.push(Write {
                kind,
                id,
                data: None,
                updated_at: now,
            });
        }
        let deleted = writes.len() - written;
        if !writes.is_empty() {
            transaction.write(&writes).await?;
        }
        Ok((transaction, written, deleted))
    }

    pub async fn clean(&self, now: i64, grace: i64) -> DomainResult<CleanupReport> {
        let before = now.saturating_sub(grace);
        let mut report = CleanupReport::default();
        let mut planned = Vec::new();
        for user in self
            .files
            .users()
            .await?
            .into_iter()
            .filter(|user| !user.is_nil())
        {
            if let Some(plan) = report.collect(user, self.plan_cleanup(user, before).await) {
                planned.push((user, plan));
            }
        }
        if let Err(error) = check_budget(planned.iter().map(|(_, plan)| plan)) {
            report.blocked = Some(error);
            return Ok(report);
        }

        for (user, plan) in planned {
            let Some(temporary) = report.collect(user, self.files.clean_temporary(user).await)
            else {
                continue;
            };
            report.deleted += temporary;
            let result = self.delete_planned(user, before, plan).await;
            if result
                .as_ref()
                .is_err_and(|error| error.code() == RATE_LIMITED)
            {
                continue;
            }
            if let Some(deleted) = report.collect(user, result) {
                report.deleted += deleted;
            }
        }
        Ok(report)
    }

    async fn plan_cleanup(&self, user: Uuid, before: i64) -> DomainResult<CleanupPlan> {
        let known = self.indexed_files(user).await?;
        CleanupPlan::unindexed(self.files.as_ref(), user, before, &known).await
    }

    async fn delete_planned(
        &self,
        user: Uuid,
        before: i64,
        mut plan: CleanupPlan,
    ) -> DomainResult<u64> {
        if plan.files.is_empty() {
            return Ok(0);
        }
        let _job = self.jobs.start(user, before)?;
        let known = self.indexed_files(user).await?;
        plan.files.retain(|file| !known.contains(file));
        plan.delete(self.files.as_ref()).await
    }

    /// A reset removes the backup index by cascade. Keep indexed snapshots and anything
    /// written at or after the reset, even when resuming an interrupted cleanup.
    pub async fn clean_before(&self, user: Uuid, before: i64) -> DomainResult<u64> {
        let _job = self.jobs.start(user, before)?;
        self.plan_cleanup(user, before)
            .await?
            .delete(self.files.as_ref())
            .await
    }

    async fn indexed_files(&self, user: Uuid) -> DomainResult<HashSet<BlobKey>> {
        Ok(self
            .repository
            .list(user)
            .await?
            .into_iter()
            .map(|snapshot| file_key(user, snapshot.id))
            .collect())
    }
}

fn encryption_pending() -> DomainError {
    DomainError::business_rule(
        "Finish syncing encrypted records and attachments, then retry in Server Backups.",
        "BACKUP_ENCRYPTION_PENDING",
    )
}

fn account_changed() -> DomainError {
    DomainError::business_rule(
        "The account changed during the backup or restore. Try again.",
        "BACKUP_ACCOUNT_CHANGED",
    )
}

fn too_large() -> DomainError {
    DomainError::business_rule(
        "This account has more data than a backup can hold.",
        "BACKUP_TOO_LARGE",
    )
}

fn invalid_snapshot() -> DomainError {
    DomainError::internal("core.backups.data.invalid", "Invalid server snapshot")
}

fn check_file(bytes: &[u8]) -> DomainResult<()> {
    let size = bytes.len() as u64;
    if size > crate::domains::attachments::max_upload()
        || !taskies_crypto::is_sealed_file(bytes, size)
    {
        return Err(encryption_pending());
    }
    Ok(())
}

/// Enforce the sync envelope and record limits, including on an undo snapshot.
/// A retired key remains valid here. Only the device can open and update that record.
fn checked(kind: Kind, id: &str, updated_at: i64, data: Value) -> DomainResult<Value> {
    if !encrypted(&data) {
        return Err(encryption_pending());
    }
    let change = Change {
        kind: kind.to_string(),
        id: id.to_owned(),
        source_list: None,
        base: None,
        updated_at,
        data: Some(data),
    };
    change.check().map_err(|_| encryption_pending())?;
    change.data.ok_or_else(encryption_pending)
}

/// Where a backup's file is stored.
fn file_key(user: Uuid, id: Uuid) -> BlobKey {
    BlobKey::new(user, &id.to_string())
}

/// What the settings page shows of a failed run.
fn reason(error: &DomainError) -> String {
    match error {
        DomainError::Internal { .. } => FAILED.to_owned(),
        other => other.to_string(),
    }
}

/// Enforce the cap on actual bytes, independently of storage metadata.
async fn read_bounded(mut body: BlobStream, limit: u64) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    while let Some(chunk) = poll_fn(|context| body.as_mut().poll_next(context)).await {
        let chunk = chunk?;
        if bytes.len().saturating_add(chunk.len()) as u64 > limit {
            return Err(io::Error::other("The file exceeds the backup size limit."));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

impl Restore {
    /// Check the entire archive before staging undo or writing any attachment.
    fn parse(
        user: Uuid,
        source: Uuid,
        vault: VaultStatus,
        raw: Value,
        files: Vec<Attachment>,
    ) -> DomainResult<Self> {
        let archive: Archive = serde_json::from_value(raw).map_err(|_| invalid_snapshot())?;
        let mut records = BTreeMap::new();
        let mut attachments = HashSet::new();
        for row in archive.sealed {
            if row.id != format!("{}:{}", row.kind, row.record) {
                return Err(invalid_snapshot());
            }
            let data = checked(row.kind, &row.record, row.updated_at, row.data)?;
            if row.kind == Kind::Attachments {
                attachments.insert(BlobKey::new(user, &row.record));
            }
            if records.insert((row.kind, row.record), data).is_some() {
                return Err(invalid_snapshot());
            }
        }
        let mut checked_files = Vec::with_capacity(files.len());
        for file in files {
            let key = BlobKey::parse(user, &file.id).ok_or_else(invalid_snapshot)?;
            if !attachments.remove(&key) {
                return Err(invalid_snapshot());
            }
            check_file(&file.bytes)?;
            checked_files.push((key, file.bytes));
        }
        Ok(Self {
            source,
            vault,
            records,
            files: checked_files,
        })
    }
}
