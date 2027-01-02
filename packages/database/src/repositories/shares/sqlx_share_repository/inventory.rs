use serde_json::Value;
use sqlx::types::Json;
use taskies_core::{DomainError, DomainResult, Record};
use uuid::Uuid;

use crate::repositories::query_error;
use crate::repositories::records::{lock_error, lock_users};
use crate::repositories::shares::sqlx_share_repository::SqlxShareRepository;

const MAX_RECORDS: i64 = 1_000;
const MAX_RECORD_BYTES: i64 = 1024 * 1024;

#[derive(Debug)]
pub struct ListInventory {
    pub list: String,
    pub history: Uuid,
    pub boundary: i64,
    pub records: Vec<Record>,
}

#[derive(sqlx::FromRow)]
struct InventoryRow {
    list_id: String,
    history: Uuid,
    boundary: i64,
    records: Option<Json<Vec<StoredRecord>>>,
}

type StoredRecord = (String, String, i64, i64, Value);

fn decode_record((kind, id, seq, updated_at, data): StoredRecord) -> DomainResult<Record> {
    Ok(Record {
        kind: kind
            .parse()
            .map_err(|error| DomainError::internal("database.inventory.kind.invalid", error))?,
        id,
        data: Some(data),
        seq,
        updated_at,
    })
}

impl SqlxShareRepository {
    pub async fn inventory(&self, user: Uuid, group: Uuid) -> DomainResult<Option<ListInventory>> {
        let key = "database.inventory.list.failed";
        let query_failed = query_error(key);
        let mut transaction = self.pool.begin().await.map_err(query_failed)?;
        let owner: Option<Uuid> = sqlx::query_scalar(
            "SELECT binding.owner_id FROM list_groups binding
             WHERE binding.group_id = $1 AND (binding.owner_id = $2 OR EXISTS (
               SELECT 1 FROM list_members member WHERE member.owner_id = binding.owner_id
                 AND member.list_id = binding.list_id AND member.user_id = $2
                 AND member.accepted_at IS NOT NULL))",
        )
        .bind(group)
        .bind(user)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(query_failed)?;
        let Some(owner) = owner else {
            return Ok(None);
        };
        lock_users(&mut transaction, &[owner])
            .await
            .map_err(|error| lock_error(key, error))?;

        // Recheck access after taking the owner's sync lock. Read the history, scope and
        // complete inventory in one snapshot, without handing an oversized batch to Rust.
        let row: Option<InventoryRow> = sqlx::query_as(
            "WITH scope AS (
               SELECT binding.owner_id, binding.list_id FROM list_groups binding
               JOIN records project ON project.kind = 'projects' AND project.id = binding.list_id
                 AND project.user_id = binding.owner_id AND project.group_id = $1::uuid::text
               WHERE binding.group_id = $1 AND binding.owner_id = $3
                 AND (binding.owner_id = $2 OR EXISTS (
                   SELECT 1 FROM list_members member WHERE member.owner_id = binding.owner_id
                     AND member.list_id = binding.list_id AND member.user_id = $2
                     AND member.accepted_at IS NOT NULL))
             ), records_at_boundary AS MATERIALIZED (
               SELECT item.kind, item.id, item.seq, item.updated_at, item.data
               FROM scope JOIN records item ON item.user_id = scope.owner_id
                 AND item.list_id = scope.list_id
               ORDER BY item.seq LIMIT ($4 + 1)
             )
             SELECT scope.list_id, clock.history, COALESCE(pg_sequence_last_value('records_seq'), 0) AS boundary,
               CASE WHEN (SELECT count(*) <= $4
                   AND sum(octet_length(data::text) + octet_length(to_json(id)::text) + 128) <= $5
                   FROM records_at_boundary) THEN
                 (SELECT jsonb_agg(jsonb_build_array(kind, id, seq, updated_at, data) ORDER BY seq)
                  FROM records_at_boundary)
               END AS records
             FROM scope CROSS JOIN auth.sharing_clock clock",
        )
        .bind(group)
        .bind(user)
        .bind(owner)
        .bind(MAX_RECORDS)
        .bind(MAX_RECORD_BYTES)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(query_failed)?;
        transaction.commit().await.map_err(query_failed)?;

        let Some(row) = row else {
            return Ok(None);
        };
        let Some(Json(records)) = row.records else {
            return Err(DomainError::business_rule(
                "This shared list is too large to verify in one read.",
                "LIST_INVENTORY_TOO_LARGE",
            ));
        };
        Ok(Some(ListInventory {
            list: row.list_id,
            history: row.history,
            boundary: row.boundary,
            records: records
                .into_iter()
                .map(decode_record)
                .collect::<DomainResult<_>>()?,
        }))
    }
}
