//! Run verified RSAuth sharing operations in Taskies' membership transaction.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use rsauth::{AuthError, Changed, ChangesInput, GroupId, Principal, RsAuth};
use serde_json::Value;
use sqlx::PgConnection;
use taskies_contracts::SavedKeys;
use taskies_core::domains::sharing::KeyStep;
use taskies_core::{DomainError, DomainResult};
use taskies_database::repositories::groups::GroupStep;
use taskies_middleware::HttpError;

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
    pub(crate) fn parse(keys: Option<Value>) -> DomainResult<Option<Self>> {
        keys.map(|keys| {
            let changes = serde_json::from_value(keys).map_err(|_| {
                DomainError::validation("The group key change is invalid.").with_field("keys")
            })?;
            Ok(Self::Save(rsauth::vault::to_changes(changes)))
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
