use std::sync::Arc;

use serde_json::json;
use taskies_core::domains::sync::services::PairedTimeTarget;
use taskies_core::{Change, SyncService, testing::MemoryRecords};
use uuid::Uuid;

const REMOTE: &str = "01934567-89ab-7cde-8fab-123456789abc";
const SERVER: &str = "https://plan.example.org";

fn put(kind: &str, id: &str, data: Option<serde_json::Value>, base: Option<i64>) -> Change {
    Change {
        source_list: None,
        kind: kind.into(),
        id: id.into(),
        data,
        base,
        updated_at: 20,
    }
}

#[tokio::test]
async fn paired_time_fences_an_entry_removal_and_denies_an_unrelated_account() {
    let owner = Uuid::new_v4();
    let service = SyncService::new(Arc::new(MemoryRecords::default()));
    let task = json!({
        "id": "cycle", "projectId": "training", "title": "Cycle",
        "createdAt": 20, "updatedAt": 20,
        "links": [{ "app": "milestones", "server": SERVER, "id": REMOTE }],
    });
    let time = |id, task| {
        json!({
            "id": id, "taskId": task, "startedAt": 20, "endedAt": 120,
            "pausedMs": 12, "note": "Recorded", "createdAt": 20, "updatedAt": 20,
        })
    };
    let accepted = service
        .sync(
            owner,
            0,
            vec![
                put("tasks", "cycle", Some(task), None),
                put("timeEntries", "entry", Some(time("entry", "cycle")), None),
                put(
                    "timeEntries",
                    "elsewhere",
                    Some(time("elsewhere", "other")),
                    None,
                ),
            ],
        )
        .await
        .expect("seed")
        .accepted;
    assert_eq!(accepted.len(), 3);
    let entry = accepted
        .iter()
        .find(|row| row.id == "entry")
        .expect("entry");
    let target = || PairedTimeTarget {
        id: "cycle".into(),
        server: SERVER.into(),
        remote_id: REMOTE.into(),
    };
    assert!(service.paired_time(Uuid::new_v4(), target()).await.is_err());
    let first = service
        .paired_time(owner, target())
        .await
        .expect("snapshot");
    assert_eq!(first.task_created_at, 20);
    assert_eq!(first.entries.len(), 1);
    assert_eq!(first.entries[0].id, "entry");
    assert_eq!(first.entries[0].duration(120), 88);
    let removed = service
        .sync(
            owner,
            0,
            vec![put("timeEntries", "entry", None, Some(entry.seq))],
        )
        .await
        .expect("delete")
        .accepted[0]
        .seq;
    let next = service.paired_time(owner, target()).await.expect("latest");
    assert!(next.entries.is_empty());
    assert_eq!(next.generation, removed);
    assert!(next.generation > first.generation);
    let mut wrong = target();
    wrong.server = "https://other.example.org".into();
    assert!(service.paired_time(owner, wrong).await.is_err());
}
