use std::sync::Arc;

use serde_json::json;
use taskies_core::domains::sync::services::PairedCompletionEdit;
use taskies_core::{
    Change, DomainError, Kind, RecordRepository, SyncService, testing::MemoryRecords,
};
use uuid::Uuid;

const REMOTE: &str = "01934567-89ab-7cde-8fab-123456789abc";
const SERVER: &str = "https://plan.example.org";

fn edit(id: &str, base: i64, done: bool) -> PairedCompletionEdit {
    PairedCompletionEdit {
        id: id.into(),
        base,
        server: SERVER.into(),
        remote_id: REMOTE.into(),
        done,
    }
}

#[tokio::test]
async fn paired_completion_preserves_fields_and_rejects_stale_and_non_leaf_writes() {
    let owner = Uuid::new_v4();
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone());
    let task = json!({
        "id": "cycle", "projectId": "training", "title": "Cycle",
        "notes": "**Keep**", "createdAt": 20, "updatedAt": 20,
        "priority": 2, "completedAt": null, "otherApp": { "keep": true },
        "links": [{ "app": "milestones", "server": SERVER, "id": REMOTE }],
    });
    let put = |id: &str, data, base| Change {
        source_list: None,
        kind: "tasks".into(),
        id: id.into(),
        data: Some(data),
        base,
        updated_at: 20,
    };
    let base = service
        .sync(owner, 0, vec![put("cycle", task.clone(), None)])
        .await
        .expect("seed")
        .accepted[0]
        .seq;
    assert!(matches!(
        service
            .update_paired_completion(Uuid::new_v4(), edit("cycle", base, true))
            .await,
        Err(DomainError::EntityNotFound { .. })
    ));
    let mut wrong = edit("cycle", base, true);
    wrong.server = "https://unrelated.example.org".into();
    assert!(
        service
            .update_paired_completion(owner, wrong)
            .await
            .is_err()
    );
    let completed = service
        .update_paired_completion(owner, edit("cycle", base, true))
        .await
        .expect("complete")
        .accepted[0]
        .seq;
    assert!(matches!(
        service.update_paired_completion(owner, edit("cycle", base, false)).await,
        Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "COMPLETION_SYNC_CONFLICT"
    ));
    let replay = service
        .update_paired_completion(owner, edit("cycle", completed, true))
        .await
        .expect("current completion");
    assert_eq!(replay.accepted[0].seq, completed);
    let reopened = service
        .update_paired_completion(owner, edit("cycle", completed, false))
        .await
        .expect("reopen")
        .accepted[0]
        .seq;
    let actual = records
        .find(owner, Kind::Tasks, "cycle")
        .await
        .expect("find")
        .expect("task");
    assert_eq!(actual.seq, reopened);
    let mut expected = task.clone();
    expected["updatedAt"] = json!(actual.updated_at);
    assert_eq!(actual.data, Some(expected));

    let mut child = task.clone();
    child["id"] = json!("child");
    child["parentId"] = json!("cycle");
    let mut habit = task.clone();
    habit["id"] = json!("habit");
    habit["links"].as_array_mut().expect("links").push(json!({
        "app": "habits", "server": "https://habits.example.org", "id": "habit"
    }));
    let mut recurrence = task;
    recurrence["id"] = json!("repeat");
    recurrence["due"] = json!({ "date": "2026-12-20", "time": null });
    recurrence["recurrence"] = json!({ "rule": "FREQ=DAILY" });
    let seeded = service
        .sync(
            owner,
            0,
            vec![
                put("child", child, None),
                put("habit", habit, None),
                put("repeat", recurrence, None),
            ],
        )
        .await
        .expect("seed incompatible tasks");
    assert_eq!(seeded.accepted.len(), 3);
    let sequence = |id| {
        seeded
            .accepted
            .iter()
            .find(|row| row.id == id)
            .expect("accepted")
            .seq
    };
    for (id, seq) in [
        ("cycle", reopened),
        ("habit", sequence("habit")),
        ("repeat", sequence("repeat")),
    ] {
        assert!(matches!(
            service.update_paired_completion(owner, edit(id, seq, true)).await,
            Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "COMPLETION_SYNC_UNAVAILABLE"
        ));
    }
    let leaf = service
        .update_paired_completion(owner, edit("child", sequence("child"), true))
        .await
        .expect("explicit leaf")
        .accepted[0]
        .seq;
    assert_eq!(
        records
            .find(owner, Kind::Tasks, "child")
            .await
            .expect("find")
            .expect("child")
            .seq,
        leaf
    );
    assert_eq!(
        records
            .find(owner, Kind::Tasks, "cycle")
            .await
            .expect("find")
            .expect("parent")
            .seq,
        reopened
    );
}
