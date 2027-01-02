use std::collections::HashSet;

use uuid::Uuid;

use crate::domains::attachments::{BlobKey, BlobStore, Stored};
use crate::shared::errors::{DomainError, DomainResult};

#[derive(Debug, Default)]
pub struct CleanupReport {
    pub deleted: u64,
    pub failures: Vec<(Uuid, DomainError)>,
    pub blocked: Option<DomainError>,
}

impl CleanupReport {
    pub(crate) fn collect<T>(&mut self, user: Uuid, result: DomainResult<T>) -> Option<T> {
        match result {
            Ok(value) => Some(value),
            Err(error) => {
                self.failures.push((user, error));
                None
            }
        }
    }
}

pub(crate) struct CleanupPlan {
    pub(crate) files: Vec<BlobKey>,
    total: usize,
    inferred: usize,
}

pub(crate) enum FileStatus {
    Protected,
    Deleted,
    Orphan,
}

impl CleanupPlan {
    pub(crate) async fn load(
        store: &dyn BlobStore,
        user: Uuid,
        before: i64,
        status: impl Fn(&Stored) -> FileStatus,
    ) -> DomainResult<Self> {
        let mut plan = Self {
            files: Vec::new(),
            total: 0,
            inferred: 0,
        };
        for file in store
            .list(user)
            .await?
            .into_iter()
            .filter(|file| file.key.user == user)
        {
            plan.total += 1;
            if file.modified >= before {
                continue;
            }
            match status(&file) {
                FileStatus::Protected => continue,
                FileStatus::Deleted => {}
                FileStatus::Orphan => plan.inferred += 1,
            }
            plan.files.push(file.key);
        }
        Ok(plan)
    }

    pub(crate) async fn unindexed(
        store: &dyn BlobStore,
        user: Uuid,
        before: i64,
        known: &HashSet<BlobKey>,
    ) -> DomainResult<Self> {
        Self::load(store, user, before, |file| {
            if known.contains(&file.key) {
                FileStatus::Protected
            } else {
                FileStatus::Orphan
            }
        })
        .await
    }

    pub(crate) async fn delete(self, store: &dyn BlobStore) -> DomainResult<u64> {
        let mut deleted = 0;
        for key in self.files {
            deleted += u64::from(store.delete(&key).await?);
        }
        Ok(deleted)
    }
}

pub(crate) fn check_budget<'a>(plans: impl Iterator<Item = &'a CleanupPlan>) -> DomainResult<()> {
    let (inferred, total) = plans.fold((0, 0), |(inferred, total), plan| {
        (inferred + plan.inferred, total + plan.total)
    });
    if inferred > total / 2 {
        return Err(DomainError::business_rule(
            format!(
                "Cleanup found {inferred} unindexed files out of {total}. Verify the database and storage pairing."
            ),
            "STORAGE_CLEANUP_LIMIT",
        ));
    }
    Ok(())
}

#[cfg(test)]
#[path = "../../../tests/attachments/cleanup_isolation.rs"]
mod tests;
