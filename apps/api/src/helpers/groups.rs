//! Run verified RSAuth sharing operations in Taskies' membership transaction.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use rsauth::contracts::SharingChangesRequest;
use rsauth::{AuthError, Changed, ChangesInput, GroupId, Principal, RsAuth};
use sqlx::PgConnection;
use taskies_contracts::SavedKeys;
use taskies_contracts::sync::StoredJson;
use taskies_core::domains::sharing::KeyStep;
use taskies_core::{DomainError, DomainResult};
use taskies_database::repositories::groups::{GroupStep, reserve_list_groups};
use taskies_database::{DbPool, SqlxShareRepository};
use taskies_middleware::HttpError;
use uuid::Uuid;

#[async_trait]
pub(crate) trait ListWrites: Send + Sync {
    async fn save(
        &self,
        principal: &Principal,
        changes: &ChangesInput,
        reserved: &[(Uuid, String)],
    ) -> Result<Changed, HttpError>;

    async fn decline_all(&self, principal: &Principal) -> Result<(), HttpError>;
}

pub(crate) struct PostgresListWrites {
    pub auth: RsAuth,
    pub db: DbPool,
}

#[async_trait]
impl ListWrites for PostgresListWrites {
    async fn save(
        &self,
        principal: &Principal,
        changes: &ChangesInput,
        reserved: &[(Uuid, String)],
    ) -> Result<Changed, HttpError> {
        let mut transaction = self.db.begin().await.map_err(write_failed)?;
        let saved = self
            .auth
            .sharing_on(&mut transaction)
            .change_groups(principal, changes)
            .await?;
        reserve_list_groups(&mut transaction, principal.user_id.as_uuid(), reserved).await?;
        transaction.commit().await.map_err(write_failed)?;
        Ok(saved)
    }

    async fn decline_all(&self, principal: &Principal) -> Result<(), HttpError> {
        let user = principal.user_id.as_uuid();
        let mut transaction = SqlxShareRepository::new(self.db.clone())
            .begin_invitations(user)
            .await?;
        self.auth
            .sharing_on(&mut transaction)
            .decline_all(principal)
            .await?;
        SqlxShareRepository::decline_all_in(&mut transaction, user).await?;
        transaction.commit().await.map_err(write_failed)?;
        Ok(())
    }
}

fn write_failed(error: sqlx::Error) -> DomainError {
    if matches!(error, sqlx::Error::PoolTimedOut) {
        return DomainError::business_rule(
            "The database is busy. Try again shortly.",
            "DATABASE_BUSY",
        );
    }
    match error
        .as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .as_deref()
    {
        Some("40P01" | "40001") => DomainError::business_rule(
            "The group keys changed. Read the list again.",
            "SHARING_CONFLICT",
        ),
        Some("57014") => {
            DomainError::business_rule("The database is busy. Try again shortly.", "DATABASE_BUSY")
        }
        _ => DomainError::internal("api.sharing.lists.write.failed", error),
    }
}

pub(crate) enum Change {
    Save(ChangesInput),
    Accept(GroupId),
}

type Outcome = Result<Option<Changed>, AuthError>;

#[derive(Default)]
pub(crate) struct Answer(Arc<Mutex<Option<Outcome>>>);

impl Answer {
    /// Return RSAuth's error code to the client when its step refused the change.
    pub(crate) fn finish(
        self,
        membership: DomainResult<()>,
    ) -> Result<Option<SavedKeys>, HttpError> {
        let answer = self.0.lock().map_err(answer_error)?.take().transpose()?;
        membership?;
        Ok(answer.flatten().map(|saved| SavedKeys {
            history: saved.history.to_string(),
            position: saved.position,
            revision: saved.revision,
        }))
    }
}

struct RsAuthStep {
    auth: RsAuth,
    principal: Principal,
    change: Change,
    answer: Arc<Mutex<Option<Outcome>>>,
}

impl Change {
    pub(crate) fn parse(keys: Option<StoredJson>) -> DomainResult<Option<Self>> {
        keys.map(|keys| {
            let changes: SharingChangesRequest =
                serde_json::from_str(keys.0.get()).map_err(|_| {
                    DomainError::validation("The group key change is invalid.").with_field("keys")
                })?;
            if changes.groups.iter().any(|group| group.new) || !changes.delete.is_empty() {
                return Err(DomainError::validation(
                    "This list operation cannot create or delete keys.",
                )
                .with_field("keys"));
            }
            Ok(Self::Save(changes.into()))
        })
        .transpose()
    }
}

pub(crate) fn step(
    auth: &RsAuth,
    principal: Principal,
    change: Option<Change>,
) -> (KeyStep, Answer) {
    let answer = Answer::default();
    let Some(change) = change else {
        return (KeyStep::none(), answer);
    };
    let step: Box<dyn GroupStep> = Box::new(RsAuthStep {
        auth: auth.clone(),
        principal,
        change,
        answer: Arc::clone(&answer.0),
    });
    (KeyStep::new(step), answer)
}

#[async_trait]
impl GroupStep for RsAuthStep {
    async fn run(self: Box<Self>, connection: &mut PgConnection) -> DomainResult<()> {
        let mut sharing = self.auth.sharing_on(connection);
        let outcome = match self.change {
            Change::Save(changes) => sharing
                .change_groups(&self.principal, &changes)
                .await
                .map(Some),
            Change::Accept(group) => match sharing.accept(&self.principal, group).await {
                Err(AuthError::NotFound { .. }) => return Err(key_not_accepted()),
                result => result.map(|()| None),
            },
        };
        let succeeded = outcome.is_ok();
        *self.answer.lock().map_err(answer_error)? = Some(outcome);
        if succeeded {
            Ok(())
        } else {
            Err(DomainError::business_rule(
                "The key of the list could not be changed.",
                "KEYS_REFUSED",
            ))
        }
    }
}

pub(crate) fn key_not_accepted() -> DomainError {
    DomainError::business_rule("Accept the key of this list first.", "KEY_NOT_ACCEPTED")
}

fn answer_error<T>(_: std::sync::PoisonError<T>) -> DomainError {
    DomainError::internal("api.sharing.keys.result.failed", "key result lock poisoned")
}
