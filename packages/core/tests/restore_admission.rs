use std::sync::Arc;

use serde_json::json;
use taskies_core::domains::sharing::KeyStep;
use taskies_core::domains::sync::services::SyncChange;
use taskies_core::testing::MemoryRecords;
use taskies_core::testing::e2ee::FixedVault;
use taskies_core::{Change, NewMember, Record, Role, SharingService, SyncService, Synced};
use uuid::Uuid;

fn task(id: &str, title: &str, updated_at: i64) -> Change {
    Change {
        kind: "tasks".into(),
        id: id.into(),
        data: Some(json!({
            "id": id, "projectId": "work", "title": title,
            "createdAt": 1, "updatedAt": updated_at,
        })),
        updated_at,
        base: None,
        source_list: None,
    }
}

async fn restore(service: &SyncService, user: Uuid, cursor: i64, changes: Vec<Change>) -> Synced {
    service
        .exchange(
            user,
            cursor,
            changes
                .into_iter()
                .map(|change| SyncChange {
                    change,
                    create_if_missing: true,
                })
                .collect(),
        )
        .await
        .expect("restore reply")
        .map_pull(Record::decoded)
        .expect("decoded rows")
}

#[tokio::test]
async fn restore_creates_only_missing_rows_and_leaves_tombstones_intact() {
    let service = SyncService::new(Arc::new(MemoryRecords::default()));
    let owner = Uuid::new_v4();
    let seed = service
        .sync(
            owner,
            0,
            vec![
                task("edited", "Server edit", 10),
                task("deleted", "Original", 10),
            ],
        )
        .await
        .expect("seed");
    let deleted = service
        .sync(
            owner,
            seed.cursor,
            vec![Change {
                data: None,
                ..task("deleted", "Original", 20)
            }],
        )
        .await
        .expect("delete");
    assert_eq!(deleted.accepted.len(), 1);

    let retained = |id| task(id, "Retained local copy", 50);
    let synced = restore(
        &service,
        owner,
        deleted.cursor,
        vec![retained("missing"), retained("edited"), retained("deleted")],
    )
    .await;
    assert_eq!(synced.accepted.len(), 1);
    assert_eq!(synced.accepted[0].id, "missing");
    assert_eq!(synced.rejected.len(), 2);
    let current = |id| {
        synced
            .rejected
            .iter()
            .find(|change| change.id == id)
            .and_then(|change| change.current.as_ref())
            .expect("current server row")
    };
    assert_eq!(
        current("edited")
            .data
            .as_ref()
            .and_then(|row| row["title"].as_str()),
        Some("Server edit")
    );
    assert!(current("deleted").data.is_none());
    assert_eq!(current("deleted").seq, deleted.accepted[0].seq);

    let updated = service
        .sync(
            owner,
            synced.cursor,
            vec![Change {
                base: Some(0),
                ..task("edited", "Ordinary edit", 60)
            }],
        )
        .await
        .expect("ordinary edit");
    assert_eq!(updated.accepted[0].id, "edited");
}

#[tokio::test]
async fn restore_origin_cannot_delete_or_move_a_row() {
    let service = SyncService::new(Arc::new(MemoryRecords::default()));
    let owner = Uuid::new_v4();
    let result = restore(
        &service,
        owner,
        0,
        vec![
            Change {
                data: None,
                ..task("deleted", "Original", 10)
            },
            Change {
                source_list: Some("joined".into()),
                ..task("moved", "Original", 10)
            },
            Change {
                base: Some(0),
                ..task("with-base", "Original", 10)
            },
        ],
    )
    .await;
    assert!(result.accepted.is_empty());
    assert_eq!(result.rejected.len(), 3);
    assert!(
        result
            .rejected
            .iter()
            .all(|change| change.message.as_deref()
                == Some("Create if missing requires a live owned record without a base."))
    );
}

#[tokio::test]
async fn restoration_cannot_create_rows_in_a_joined_list() {
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone());
    let sharing = SharingService::new(records, Arc::new(FixedVault::default()));
    let owner = Uuid::new_v4();
    let editor = Uuid::new_v4();
    let project = Change {
        kind: "projects".into(),
        id: "work".into(),
        data: Some(json!({"id":"work","name":"Work","createdAt":1,"updatedAt":1})),
        updated_at: 1,
        base: None,
        source_list: None,
    };
    service
        .sync(owner, 0, vec![project])
        .await
        .expect("project");
    sharing
        .invite(
            owner,
            "work",
            NewMember {
                user: editor,
                role: Role::Editor,
                invited_as: "Editor".into(),
            },
            KeyStep::none(),
        )
        .await
        .expect("invite editor");
    let invitation = sharing
        .invitations(editor, 0)
        .await
        .expect("invitations")
        .remove(0);
    sharing
        .accept(editor, invitation.id, KeyStep::none())
        .await
        .expect("join");

    let refused = restore(&service, editor, 0, vec![task("new", "Private copy", 10)]).await;
    assert!(refused.accepted.is_empty());
    assert_eq!(
        refused.rejected[0].message.as_deref(),
        Some("Only records you own can be restored.")
    );
    let edited = service
        .sync(editor, refused.cursor, vec![task("new", "New task", 10)])
        .await
        .expect("ordinary editor write");
    assert_eq!(edited.accepted[0].id, "new");
}
