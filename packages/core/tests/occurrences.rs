use std::sync::Arc;

use serde_json::{Value, json};
use taskies_core::domains::sync::services::{OccurrenceAction, OccurrenceEdit};
use taskies_core::{Change, Kind, RecordRepository, SyncService, testing::MemoryRecords};
use uuid::Uuid;

fn task(id: &str, parent: Option<&str>) -> Value {
    json!({
        "id": id, "parentId": parent, "projectId": "health", "title": "Exercise",
        "due": {"date": "2026-12-20", "time": null},
        "recurrence": {"rule":"FREQ=DAILY;COUNT=4", "fromCompletion":false},
        "createdAt": 10, "updatedAt": 10,
        "links": [{"app": "milestones", "server":"https://plan.example", "id":"exercise"}]
    })
}

fn push(id: &str, data: Value, base: Option<i64>) -> Change {
    Change {
        source_list: None,
        kind: "tasks".to_owned(),
        id: id.to_owned(),
        data: Some(data),
        base,
        updated_at: 20,
    }
}

#[tokio::test]
async fn persists_one_receipt_and_reports_current_version_on_retries_and_undo() {
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone());
    let owner = Uuid::new_v4();
    let task_data = task("exercise", None);
    let base = service
        .sync(owner, 0, vec![push("exercise", task_data.clone(), None)])
        .await
        .expect("seed")
        .accepted[0]
        .seq;
    let operation = Uuid::new_v4();
    let mark = |id| OccurrenceEdit {
        id,
        base,
        action: OccurrenceAction::Complete("2026-12-20T09:00:00".to_owned()),
    };
    let complete = service
        .change_occurrence(owner, "exercise", mark(operation))
        .await
        .expect("roll");
    let summary = complete.summary.expect("receipt");
    assert_eq!(summary.total, 1);
    assert_eq!(summary.version, 1);
    assert_eq!(
        summary.next_occurrence.expect("next").date.to_string(),
        "2026-12-21"
    );
    assert!(summary.last_completed_at.is_some());
    for id in [operation, Uuid::new_v4()] {
        let retry = service
            .change_occurrence(owner, "exercise", mark(id))
            .await
            .expect("retry");
        assert_eq!(retry.seq, complete.seq);
        assert_eq!(retry.summary.expect("same receipt").id, operation);
    }
    let mut stale_data = task_data.clone();
    stale_data["updatedAt"] = json!(999_999);
    let stale = service
        .sync(owner, 0, vec![push("exercise", stale_data, Some(base))])
        .await
        .expect("stale full snapshot");
    assert_eq!(stale.rejected.len(), 1);

    let undo_id = Uuid::new_v4();
    let correction = service
        .change_occurrence(
            owner,
            "exercise",
            OccurrenceEdit {
                id: undo_id,
                base: complete.seq,
                action: OccurrenceAction::Undo(operation),
            },
        )
        .await
        .expect("undo");
    let corrected = correction.summary.expect("correction");
    assert_eq!(corrected.id, undo_id);
    assert_eq!(corrected.version, 2);
    assert_eq!(corrected.total, 0);
    assert!(corrected.last_completed_at.is_none());
    assert_eq!(
        corrected
            .next_occurrence
            .expect("restored")
            .date
            .to_string(),
        "2026-12-20"
    );
    let stored = records
        .find(owner, Kind::Tasks, "exercise")
        .await
        .expect("record")
        .expect("exists");
    assert_eq!(stored.data.expect("task")["due"]["date"], "2026-12-20");
    assert!(
        service
            .occurrence(Uuid::new_v4(), "exercise")
            .await
            .is_err()
    );
    let replay = service
        .change_occurrence(owner, "exercise", mark(operation))
        .await
        .expect("old replay");
    assert_eq!(replay.seq, correction.seq);
    assert_eq!(replay.summary.expect("existing correction").id, undo_id);
}

#[tokio::test]
async fn preserves_existing_subtask_completion_rules() {
    let service = SyncService::new(Arc::new(MemoryRecords::default()));
    let owner = Uuid::new_v4();
    let parent = push("parent", task("parent", None), None);
    let child = push("child", task("child", Some("parent")), None);
    service
        .sync(owner, 0, vec![parent, child])
        .await
        .expect("seed");
    let base = service
        .occurrence(owner, "parent")
        .await
        .expect("parent")
        .seq;
    let result = service
        .change_occurrence(
            owner,
            "parent",
            OccurrenceEdit {
                id: Uuid::new_v4(),
                base,
                action: OccurrenceAction::Complete("2026-12-20T09:00:00".to_owned()),
            },
        )
        .await;
    assert!(result.is_err());
    assert!(
        service
            .occurrence(owner, "parent")
            .await
            .expect("unchanged")
            .summary
            .is_none()
    );
}
