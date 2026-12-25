use std::sync::Arc;

use serde_json::json;
use taskies_core::domains::sync::services::PairedTitleEdit;
use taskies_core::{Change, Kind, Reason, RecordRepository, SyncService, testing::MemoryRecords};
use uuid::Uuid;

#[tokio::test]
async fn title_edits_keep_unknown_fields_and_report_tombstones_as_conflicts() {
    let owner = Uuid::new_v4();
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone());
    let server = "https://plan.example.org";
    let remote_id = "01934567-89ab-7cde-8fab-123456789abc";
    let mut data = json!({
        "id":"brief","projectId":"work","title":"Draft","notes":"Keep",
        "createdAt":20,"updatedAt":20,"priority":2,"additional":{"key":1},
        "links":[{"app":"milestones","server":server,"id":remote_id}]
    });
    let change = |data, base, updated_at| Change {
        source_list: None,
        kind: "tasks".into(),
        id: "brief".into(),
        data,
        base,
        updated_at,
    };
    let original = service
        .write(owner, vec![change(Some(data.clone()), None, 20)])
        .await
        .expect("seed")[0]
        .seq;
    let edit = |base| PairedTitleEdit {
        id: "brief".into(),
        base,
        title: "Review".into(),
        server: server.into(),
        remote_id: remote_id.into(),
    };
    let saved = service
        .update_paired_title(owner, edit(original))
        .await
        .expect("edit");
    let stored = records
        .find(owner, Kind::Tasks, "brief")
        .await
        .expect("read")
        .expect("task");
    data["title"] = json!("Review");
    data["updatedAt"] = json!(stored.updated_at);
    assert_eq!(stored.data, Some(data));
    assert_eq!(saved.cursor, stored.seq);
    let unchanged = service
        .update_paired_title(owner, edit(stored.seq))
        .await
        .expect("unchanged");
    assert_eq!(unchanged, saved);
    let deleted = service
        .write(
            owner,
            vec![change(None, Some(stored.seq), stored.updated_at + 1)],
        )
        .await
        .expect("delete")[0]
        .seq;
    let conflict = service
        .update_paired_title(owner, edit(stored.seq))
        .await
        .expect("conflict");
    assert!(conflict.accepted.is_empty());
    assert_eq!(conflict.cursor, deleted);
    assert_eq!(conflict.rejected[0].reason, Reason::Conflict);
    assert!(
        conflict.rejected[0]
            .current
            .as_ref()
            .is_some_and(|row| row.seq == deleted && row.data.is_none())
    );
}
