//! Encrypted records for tests (`docs/e2ee.md`), from the crate that owns the format, and a vault
//! port to go with them.

use std::sync::Mutex;

use serde_json::{Value, json};
use taskies_crypto::testing::{keys, list_ring};
use taskies_crypto::{KeyRing, Keys, OsRandom, Part, Shared, VaultStatus, seal_part};
use taskies_domain::sync::{list_of, split};
use uuid::Uuid;

use crate::domains::sync::repositories::{JobRecords, OpenAccount, VaultJob};
use crate::testing::sharing::GroupLookup;
use crate::{DomainResult, Kind, Vaults};

pub use taskies_crypto::testing::{envelope, file, group_kid, kid, shared, status};

/// A vault with a changeable account key ID and an optional list for one owner.
#[derive(Default, Debug)]
pub struct FixedVault {
    current: Mutex<Option<String>>,
    managed: bool,
    list: Option<(Uuid, KeyRing)>,
}

impl FixedVault {
    pub fn managed() -> Self {
        Self {
            current: Mutex::new(Some(kid())),
            managed: true,
            list: None,
        }
    }

    pub fn managed_list(owner: Uuid, group: &str, shared: bool) -> Self {
        Self {
            list: Some((owner, list_ring(&owner.to_string(), group, shared))),
            ..Self::managed()
        }
    }

    pub fn rotated_list(owner: Uuid, group: &str) -> (Self, Self) {
        let managed = |ring| Self {
            list: Some((owner, ring)),
            ..Self::managed()
        };
        let (due, renewed) = taskies_crypto::testing::rotated_list(&owner.to_string(), group);
        (managed(due), managed(renewed))
    }

    pub fn set(&self, kid: Option<String>) {
        *self.current.lock().expect("vault lock") = kid;
    }

    pub fn list_keys(&self, group: &str) -> &Keys {
        let (_, ring) = self.list.as_ref().expect("list fixture");
        ring.group(group).expect("list group").keys()
    }

    /// A device writes both parts, including the owner's list binding on projects.
    pub fn list_record(&self, group: &str, kind: Kind, id: &str, data: &Value) -> Value {
        let list = list_of(kind, data).expect("list");
        let mut parts = split(kind, data).expect("list record");
        if kind == Kind::Projects {
            parts.own.insert("group".into(), json!(group));
        }
        let seal = |key: &Keys, part, data: &Value| {
            seal_part(key, &mut OsRandom, part, kind.as_str(), id, data).expect("seal")
        };
        json!(Shared {
            list: list.to_owned(),
            group: group.to_owned(),
            shared: seal(self.list_keys(group), Part::Shared, &parts.shared),
            own: Some(seal(&keys(), Part::Own, &Value::Object(parts.own))),
        })
    }
}

#[async_trait::async_trait]
impl GroupLookup for FixedVault {
    async fn group(&self, user: Uuid, group: &str) -> DomainResult<Option<VaultStatus>> {
        let held = self
            .list
            .as_ref()
            .filter(|(owner, _)| *owner == user)
            .and_then(|(_, ring)| ring.group(group));
        Ok(held.map(|list| {
            let mut current = status(&list.keys().kid().to_string());
            current.epoch = list.header().map_or(0, |header| header.epoch);
            current
        }))
    }
}

#[async_trait::async_trait]
impl Vaults for FixedVault {
    async fn with_milestones(
        &self,
        user: Uuid,
        groups: &[String],
        records: JobRecords<'_>,
        job: VaultJob<'_>,
    ) -> DomainResult<()> {
        if self.managed && *self.current.lock().expect("vault lock") == Some(kid()) {
            let ring = match &self.list {
                Some((owner, ring))
                    if *owner == user && groups.iter().any(|id| ring.group(id).is_some()) =>
                {
                    ring.clone()
                }
                _ => KeyRing::new(),
            };
            let locked: Vec<_> = ring
                .groups()
                .map(|(id, _)| id.to_owned())
                .chain(records.groups.iter().cloned())
                .collect();
            let transaction = if records.shared {
                records.repository.begin_shared(user, &locked).await?
            } else {
                records.repository.begin_job(user, &locked).await?
            };
            job(
                OpenAccount {
                    keys: keys(),
                    ring,
                    trust: taskies_crypto::Trust::new(),
                    retired: Vec::new(),
                    status: status(&kid()),
                },
                transaction,
            )
            .await?;
        }
        Ok(())
    }

    async fn status(&self, _user: Uuid) -> DomainResult<Option<VaultStatus>> {
        Ok(self
            .current
            .lock()
            .expect("vault lock")
            .as_deref()
            .map(status))
    }
}
