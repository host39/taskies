//! Sharing a list, on the in-memory storage. `taskies-database` runs the same checks on
//! `PostgreSQL`.

use std::sync::Arc;

use taskies_core::domains::sharing::KeyStep;
use taskies_core::testing::MemoryRecords;
use taskies_core::testing::sharing::{SomeVaults, World};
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
