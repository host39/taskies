//! Sharing a list, on the in-memory storage. `taskies-database` runs the same checks on
//! `PostgreSQL`.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::json;
use taskies_core::domains::sharing::{KeyStep, NewMember, Role, SharingService};
use taskies_core::domains::sync::{Change, SyncService};
use taskies_core::testing::MemoryRecords;
use taskies_core::testing::e2ee::FixedVault;
use taskies_core::testing::sharing::{SomeVaults, World};
use taskies_core::{Kind, RecordRepository, Write};
use taskies_crypto::MAX_GROUP_MEMBERS;
use uuid::Uuid;

async fn world() -> World {
    let vaults = Arc::new(SomeVaults::default());
    let records = Arc::new(MemoryRecords::default().with_group_keys(vaults.clone()));
    World::new(
        records.clone(),
        records,
        vaults,
        || KeyStep::new(()),
        std::array::from_fn(|_| Uuid::new_v4()),
    )
    .await
}

#[tokio::test]
async fn only_the_owner_manages_who_is_in_a_list() {
    world().await.checks_membership().await;
}

#[tokio::test]
async fn editors_change_tasks_for_everyone() {
    world().await.checks_editing().await;
}

#[tokio::test]
async fn viewers_change_nothing() {
    world().await.checks_viewing().await;
}

#[tokio::test]
async fn nothing_outside_the_list_can_be_reached() {
    world().await.checks_isolation().await;
}

#[tokio::test]
async fn records_with_the_same_id_stay_apart() {
    world().await.checks_same_ids().await;
}

#[tokio::test]
async fn a_restored_list_stays_private() {
    world().await.checks_restored_list().await;
}

#[tokio::test]
async fn people_who_leave_lose_the_list() {
    world().await.checks_leaving().await;
}

#[tokio::test]
async fn encrypted_accounts_share_through_a_group() {
    world().await.checks_encrypted_lists().await;
}

#[tokio::test]
async fn shared_writes_require_the_original_list() {
    world().await.checks_origins(false).await;
}

#[tokio::test]
async fn encrypted_shared_writes_require_the_original_list() {
    world().await.checks_origins(true).await;
}

#[tokio::test]
async fn a_private_group_keeps_its_records_and_requires_an_accepted_role() {
    world().await.checks_private_group().await;
}

#[tokio::test]
async fn the_fiftieth_invitation_fits_but_the_next_is_refused() {
    let records = Arc::new(MemoryRecords::default());
    let owner = Uuid::new_v4();
    let sync = SyncService::new(records.clone());
    sync.sync(
        owner,
        0,
        vec![Change {
            kind: "projects".into(),
            id: "home".into(),
            data: Some(json!({ "id": "home", "name": "Home", "createdAt": 1, "updatedAt": 1 })),
            updated_at: 1,
            base: None,
            source_list: None,
        }],
    )
    .await
    .expect("project created");
    let sharing = SharingService::new(records, Arc::new(FixedVault::default()));
    let person = |n| NewMember {
        user: Uuid::new_v4(),
        role: Role::Viewer,
        invited_as: format!("member-{n}"),
    };
    for n in 1..=50 {
        sharing
            .invite(owner, "home", person(n), KeyStep::none())
            .await
            .expect("invitation within limit");
    }
    let overflow = person(51);
    let refused = sharing
        .invite(owner, "home", overflow.clone(), KeyStep::none())
        .await
        .expect_err("the next invitation exceeds the limit");
    assert!(matches!(
        refused,
        taskies_core::DomainError::BusinessRule { rule_code, .. } if rule_code == "TOO_MANY_MEMBERS"
    ));
    assert!(
        sharing
            .invitations(overflow.user, 0)
            .await
            .expect("invitations")
            .is_empty()
    );
    assert_eq!(
        sharing.members(owner, "home").await.expect("members").len(),
        51
    );
}

#[tokio::test]
async fn cleanup_uses_key_holder_capacity_rather_than_the_active_member_limit() {
    let owner = Uuid::from_u128(1);
    let group = Uuid::from_u128(2).to_string();
    let records = Arc::new(MemoryRecords::default());
    let mut transaction = records.begin(owner).await.expect("begin");
    transaction
        .write(&[Write {
            kind: Kind::Projects,
            id: "list".to_owned(),
            data: Some(json!({"group":group,"list":"list","shared":true})),
            updated_at: 1,
        }])
        .await
        .expect("list");
    transaction.commit().await.expect("commit");

    let sharing = SharingService::new(records, Arc::new(SomeVaults::default()));
    let groups = [group.clone()];
    let absent = (0..MAX_GROUP_MEMBERS)
        .map(|id| Uuid::from_u128(10 + id as u128))
        .collect();
    let mut holders = HashMap::from([(group.clone(), absent)]);
    sharing
        .clean_keys(owner, &groups, &holders, KeyStep::new(()))
        .await
        .expect("all absent");
    holders
        .get_mut(&group)
        .expect("group")
        .push(Uuid::from_u128(1_000));
    let oversized = sharing
        .clean_keys(owner, &groups, &holders, KeyStep::new(()))
        .await
        .expect_err("too many key holders");
    assert_eq!(oversized.code(), "VALIDATION_ERROR");
}
