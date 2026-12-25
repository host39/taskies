use std::sync::Arc;

use serde_json::json;
use uuid::Uuid;

use taskies_core::domains::sync::services::PairedTaskCreate;
use taskies_core::{
    Change, DomainError, Kind, RecordRepository, SyncService, testing::MemoryRecords,
};

const ID: &str = "milestones-8fb14e37746471ca32c7581a268d83148778b10ebccda7da0b1739771b515d23";

#[tokio::test]
async fn replays_only_the_selected_task_and_preserves_a_replaced_or_deleted_row() {
    let owner = Uuid::parse_str("7fd55387-74eb-4cbc-b070-518435babfc9").expect("fixture");
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone());
    let request = || PairedTaskCreate {
        project_id: "health".to_owned(),
        title: "Cycle".to_owned(),
        server: "https://plan.example.org".to_owned(),
        peer_user_id: "5dd911bc-59fa-450f-8b10-d472dd0316ec".to_owned(),
        remote_id: "01934567-89ab-7cde-8fab-123456789abc".to_owned(),
    };
    let seeded = service
        .sync(
            owner,
            0,
            [("health", "Health"), ("travel", "Travel")]
                .into_iter()
                .map(|(id, name)| Change {
                    source_list: None,
                    kind: "projects".to_owned(),
                    id: id.to_owned(),
                    updated_at: 10,
                    base: None,
                    data: Some(json!({
                        "id": id, "name": name, "createdAt": 10, "updatedAt": 10
                    })),
                })
                .collect(),
        )
        .await
        .expect("seed selected project");
    assert_eq!(seeded.accepted.len(), 2);
    assert!(matches!(
        service.create_paired_task(Uuid::new_v4(), request()).await,
        Err(DomainError::EntityNotFound { .. })
    ));

    let first = service
        .create_paired_task(owner, request())
        .await
        .expect("create");
    let [task] = &first.accepted[..] else {
        panic!("expected one accepted task")
    };
    assert_eq!(task.id, ID);
    let replay = service
        .create_paired_task(owner, request())
        .await
        .expect("replay");
    assert_eq!(replay, first);
    let wrong_project = PairedTaskCreate {
        project_id: "travel".to_owned(),
        ..request()
    };
    assert!(matches!(
        service.create_paired_task(owner, wrong_project).await,
        Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "PAIRED_CREATE_CONFLICT"
    ));
    let record = records
        .find(owner, Kind::Tasks, ID)
        .await
        .expect("load")
        .expect("task");
    let mut data = record.data.expect("active");
    assert_eq!(data["projectId"], "health");
    assert_eq!(data["title"], "Cycle");
    assert_eq!(data["links"][0]["id"], request().remote_id);

    data["title"] = json!("Edited in Taskies");
    data["notes"] = json!("Keep these");
    let push = |data, seq| Change {
        source_list: None,
        kind: "tasks".to_owned(),
        id: ID.to_owned(),
        updated_at: record.updated_at + 1,
        base: Some(seq),
        data,
    };
    let updated = service
        .sync(owner, 0, vec![push(Some(data.clone()), task.seq)])
        .await
        .expect("edit")
        .accepted[0]
        .seq;
    let replay = service
        .create_paired_task(owner, request())
        .await
        .expect("remember changed task");
    assert_eq!(replay.accepted[0].seq, updated);
    assert_eq!(
        records
            .find(owner, Kind::Tasks, ID)
            .await
            .expect("load")
            .expect("task")
            .data,
        Some(data.clone())
    );

    data["links"] = json!([]);
    let replaced = service
        .sync(owner, 0, vec![push(Some(data), updated)])
        .await
        .expect("replace with an unrelated task")
        .accepted[0]
        .seq;
    let conflict = || async {
        assert!(matches!(
            service.create_paired_task(owner, request()).await,
            Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "PAIRED_CREATE_CONFLICT"
        ));
    };
    conflict().await;
    let deleted = service
        .sync(owner, 0, vec![push(None, replaced)])
        .await
        .expect("delete")
        .accepted[0]
        .seq;
    conflict().await;
    let stored = records
        .find(owner, Kind::Tasks, ID)
        .await
        .expect("load")
        .expect("tombstone");
    assert_eq!(stored.seq, deleted);
    assert!(stored.data.is_none());
    assert_eq!(records.count(), 3);
}
