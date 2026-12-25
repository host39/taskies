use std::sync::Arc;

use serde_json::json;
use taskies_core::domains::sync::services::PairedLabelEdit;
use taskies_core::{Change, Kind, RecordRepository, SyncService, testing::MemoryRecords};
use uuid::Uuid;

const TASK: &str = "01934567-89ab-7cde-8fab-123456789ab1";
const LABEL: &str = "01934567-89ab-7cde-8fab-123456789ab2";
const SERVER: &str = "https://plan.example.org";

fn put(kind: &str, id: &str, data: serde_json::Value, base: Option<i64>, at: i64) -> Change {
    Change {
        source_list: None,
        kind: kind.into(),
        id: id.into(),
        data: Some(data),
        base,
        updated_at: at,
    }
}

#[tokio::test]
async fn label_references_require_current_owned_records_and_survive_ordinary_edits() {
    let owner = Uuid::new_v4();
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone());
    let task = json!({
        "id": "cycle", "projectId": "training", "title": "Cycle",
        "createdAt": 20, "updatedAt": 20, "labels": ["tag", "keep"],
        "links": [{ "app": "milestones", "server": SERVER, "id": TASK }],
    });
    let label = json!({
        "id": "tag", "name": "Transit", "createdAt": 20, "updatedAt": 20,
        "color": "", "otherApp": { "keep": true },
    });
    let seeded = service
        .sync(
            owner,
            0,
            vec![
                put("tasks", "cycle", task.clone(), None, 20),
                put("labels", "tag", label.clone(), None, 20),
            ],
        )
        .await
        .expect("seed");
    let sequence = |id| {
        seeded
            .accepted
            .iter()
            .find(|row| row.id == id)
            .expect("record")
            .seq
    };
    let base = sequence("tag");
    let task_base = sequence("cycle");
    let edit = |base, linked| PairedLabelEdit {
        id: "tag".into(),
        base,
        task_id: "cycle".into(),
        task_base,
        server: SERVER.into(),
        remote_task: TASK.into(),
        remote_label: LABEL.into(),
        linked,
        verify_assignment: false,
    };
    assert!(
        service
            .update_paired_label(Uuid::new_v4(), edit(base, true))
            .await
            .is_err()
    );
    let mut stale = edit(base, true);
    stale.task_base += 1;
    assert!(service.update_paired_label(owner, stale).await.is_err());
    let mut unpaired_proof = edit(base, true);
    unpaired_proof.verify_assignment = true;
    assert!(
        service
            .update_paired_label(owner, unpaired_proof)
            .await
            .is_err()
    );
    let linked = service
        .update_paired_label(owner, edit(base, true))
        .await
        .expect("link")
        .accepted[0]
        .seq;
    let mut proof = edit(linked, true);
    proof.verify_assignment = true;
    let proven = service
        .update_paired_label(owner, proof)
        .await
        .expect("prove membership");
    assert_eq!(proven.accepted[0].seq, linked);
    assert!(
        service
            .update_paired_label(owner, edit(base, false))
            .await
            .is_err()
    );

    let saved = records
        .find(owner, Kind::Labels, "tag")
        .await
        .expect("read")
        .expect("label");
    let mut rename = label;
    rename["name"] = json!("Commute");
    rename["updatedAt"] = json!(saved.updated_at + 1);
    let renamed = service
        .sync(
            owner,
            0,
            vec![put(
                "labels",
                "tag",
                rename.clone(),
                Some(linked),
                saved.updated_at + 1,
            )],
        )
        .await
        .expect("rename")
        .accepted[0]
        .seq;
    let after_rename = records
        .find(owner, Kind::Labels, "tag")
        .await
        .expect("read")
        .expect("label")
        .data
        .expect("live");
    assert_eq!(
        after_rename["links"],
        json!([{"app": "milestones", "server": SERVER, "id": LABEL}])
    );
    assert_eq!(after_rename["otherApp"], rename["otherApp"]);
    service
        .update_paired_label(owner, edit(renamed, false))
        .await
        .expect("unlink");
    let after_unlink = records
        .find(owner, Kind::Labels, "tag")
        .await
        .expect("read")
        .expect("label")
        .data
        .expect("live");
    assert!(after_unlink.get("links").is_none());
    assert_eq!(after_unlink["name"], "Commute");
    assert_eq!(
        records
            .find(owner, Kind::Tasks, "cycle")
            .await
            .expect("read")
            .expect("task")
            .data,
        Some(task)
    );
}
