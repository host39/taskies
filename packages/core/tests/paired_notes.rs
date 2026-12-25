use std::sync::Arc;

use serde_json::json;
use taskies_core::domains::sync::services::PairedNotesEdit;
use taskies_core::{Change, Kind, RecordRepository, SyncService, testing::MemoryRecords};
use uuid::Uuid;

#[tokio::test]
async fn paired_notes_keep_raw_text_and_refuse_loss_of_existing_notes() {
    const REMOTE: &str = "01934567-89ab-7cde-8fab-123456789abc";
    const SERVER: &str = "https://plan.example.org";
    let owner = Uuid::new_v4();
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone());
    let task = json!({
        "id": "cycle", "projectId": "training", "title": "Cycle",
        "notes": "**Keep**", "createdAt": 20, "updatedAt": 20,
        "priority": 2, "otherApp": { "keep": true },
        "links": [{ "app": "milestones", "server": SERVER, "id": REMOTE }],
    });
    let put = |data, base, updated_at| Change {
        source_list: None,
        kind: "tasks".into(),
        id: "cycle".into(),
        data: Some(data),
        base,
        updated_at,
    };
    let base = service
        .sync(owner, 0, vec![put(task.clone(), None, 20)])
        .await
        .expect("seed")
        .accepted[0]
        .seq;
    let edit = |base, notes: String| PairedNotesEdit {
        id: "cycle".into(),
        base,
        server: SERVER.into(),
        remote_id: REMOTE.into(),
        notes,
    };

    let notes = "  **Plan**\r\n\r\n- café 🚲\n  ";
    let outcome = service
        .update_paired_notes(owner, edit(base, notes.into()))
        .await
        .expect("mirror");
    let accepted = outcome.accepted[0].seq;
    let stale = service
        .update_paired_notes(owner, edit(base, "stale".into()))
        .await
        .expect("conflict");
    assert!(stale.accepted.is_empty());
    assert_eq!(stale.rejected.len(), 1);
    let unchanged = service
        .update_paired_notes(owner, edit(accepted, notes.into()))
        .await
        .expect("no change");
    assert_eq!(unchanged.accepted[0].seq, accepted);
    let saved = records
        .find(owner, Kind::Tasks, "cycle")
        .await
        .expect("read")
        .expect("task");
    let mut expected = task;
    expected["notes"] = json!(notes);
    expected["updatedAt"] = json!(saved.updated_at);
    assert_eq!(saved.data, Some(expected.clone()));
    assert!(
        service
            .update_paired_notes(owner, edit(accepted, "\0".into()))
            .await
            .is_err()
    );
    let long = "🚲".repeat(5_001);
    assert!(
        service
            .update_paired_notes(owner, edit(accepted, long.clone()))
            .await
            .is_err()
    );

    expected["notes"] = json!(long);
    let updated = service
        .sync(
            owner,
            0,
            vec![put(expected, Some(accepted), saved.updated_at + 1)],
        )
        .await
        .expect("local long source")
        .accepted[0]
        .seq;
    assert!(
        service
            .update_paired_notes(owner, edit(updated, "would replace".into()))
            .await
            .is_err()
    );
    let kept = records
        .find(owner, Kind::Tasks, "cycle")
        .await
        .expect("read")
        .expect("task");
    assert_eq!(kept.seq, updated);
    assert_eq!(kept.data.expect("live")["notes"], long);
}
