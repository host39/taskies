//! The deployed sync request represents alternatives as optional fields. Select exactly one
//! operation before calling a service, keeping paired edits separate from record exchange.

use taskies_contracts::{
    PairedDeletionTarget, PairedTaskCompletion, PairedTaskCreate, PairedTaskDelete, PairedTaskLink,
    PairedTaskNotes, PairedTaskPlanning, PairedTaskTitle, PushChange, SyncRequest,
};
use taskies_core::DomainError;

#[derive(Debug)]
pub(super) enum Action {
    Exchange { cursor: i64, push: Vec<PushChange> },
    Completion(PairedTaskCompletion),
    Notes(PairedTaskNotes),
    DeletionState(PairedDeletionTarget),
    Delete(PairedTaskDelete),
    Planning(PairedTaskPlanning),
    Create(PairedTaskCreate),
    Link(PairedTaskLink),
    Title(PairedTaskTitle),
}

impl TryFrom<SyncRequest> for Action {
    type Error = DomainError;

    fn try_from(request: SyncRequest) -> Result<Self, Self::Error> {
        // Destructure every field so a new wire option requires a dispatch decision here.
        let SyncRequest {
            cursor,
            push,
            paired_completion,
            paired_notes,
            paired_deletion_state,
            paired_delete,
            paired_planning,
            paired_create,
            paired_link,
            paired_title,
        } = request;

        // The first supplied action determines the validation message for a mixed request.
        let deletion = "one paired deletion request";
        let mut actions = [
            (
                paired_completion.map(Self::Completion),
                "a paired completion edit",
            ),
            (paired_notes.map(Self::Notes), "a paired notes edit"),
            (paired_deletion_state.map(Self::DeletionState), deletion),
            (paired_delete.map(Self::Delete), deletion),
            (
                paired_planning.map(Self::Planning),
                "a paired planning edit",
            ),
            (paired_create.map(Self::Create), "a paired task creation"),
            (paired_link.map(Self::Link), "a paired task link"),
            (paired_title.map(Self::Title), "a paired title edit"),
        ]
        .into_iter()
        .filter_map(|(action, description)| action.map(|action| (action, description)));

        let Some((action, description)) = actions.next() else {
            return Ok(Self::Exchange {
                cursor: cursor.unwrap_or(0),
                push,
            });
        };
        if !push.is_empty() || cursor.is_some() || actions.next().is_some() {
            return Err(DomainError::validation(format!(
                "Send {description} by itself."
            )));
        }
        Ok(action)
    }
}

#[cfg(test)]
#[path = "../../../tests/routes/sync_action.rs"]
mod tests;
