//! Encrypted records for tests (`docs/e2ee.md`). A fixed key for both ends.

use rsauth::ports::Kid;
use rsauth::vault::{self, DataKey, Keys};
use serde_json::Value;

use crate::{Part, Shared, VaultStatus};

/// The key of [`envelope`] and [`status`].
pub fn keys() -> Keys {
    Keys::new(DataKey::new([9; 32]), vault::Kid::new([7; 16]))
}

/// The key id of [`envelope`] and [`status`].
pub fn kid() -> String {
    keys().kid().to_string()
}

/// The key of the group in [`shared`].
fn group_keys() -> Keys {
    Keys::new(DataKey::new([5; 32]), vault::Kid::new([3; 16]))
}

/// The key id of the group in [`shared`].
pub fn group_kid() -> String {
    group_keys().kid().to_string()
}

/// A vault whose key id is `kid`.
pub fn status(kid: &str) -> VaultStatus {
    VaultStatus::new(Kid::parse(kid, "kid").expect("key id"), 1)
}

/// `data` of record `kind` / `id`, encrypted with a fixed key.
pub fn envelope(kind: &str, id: &str, data: &Value) -> Value {
    let sealed = crate::seal(&keys(), &mut source(), kind, id, data).expect("sealed");
    serde_json::to_value(sealed).expect("json")
}

/// One short fixture file sealed with the same test key as its metadata.
pub fn file(id: &str, bytes: &[u8]) -> Vec<u8> {
    let mut sealer = crate::seal_file(&keys(), &mut source(), id);
    let mut sealed = sealer.header().to_vec();
    sealed.extend(sealer.seal(bytes, true).expect("sealed fixture file"));
    sealed
}

/// `data` of record `kind` / `id` in the shared list `list` of `group`, encrypted with a fixed
/// key, with `own` for its owner alone.
pub fn shared(
    [kind, id]: [&str; 2],
    [list, group]: [&str; 2],
    data: &Value,
    own: Option<&Value>,
) -> Value {
    let seal = |keys: &Keys, part, data| {
        crate::seal_part(keys, &mut source(), part, kind, id, data).expect("sealed")
    };
    let record = Shared {
        list: list.to_owned(),
        group: group.to_owned(),
        shared: seal(&group_keys(), Part::Shared, data),
        own: own.map(|own| seal(&keys(), Part::Own, own)),
    };
    serde_json::to_value(record).expect("json")
}

/// Bytes that are the same in every run.
fn source() -> impl FnMut(&mut [u8]) {
    let mut counter = 0u8;
    move |bytes: &mut [u8]| {
        for byte in bytes {
            counter = counter.wrapping_add(1);
            *byte = counter;
        }
    }
}

/// A newly committed list under the managed fixture's account key.
#[cfg(feature = "server")]
pub fn list_ring(owner: &str, group: &str, shared: bool) -> vault::KeyRing {
    create_list(owner, group, shared, &keys())
}

#[cfg(feature = "server")]
fn create_list(owner: &str, group: &str, shared: bool, account: &Keys) -> vault::KeyRing {
    use rsauth::vault::{
        Access, Caller, Changed, Identity, KeyRing, Operation, OsRandom, People, Planned, Trust,
        new_id,
    };

    let identity = Identity::generate(&mut OsRandom, owner).expect("identity");
    let mut trust = Trust::new();
    let mut ring = KeyRing::new();
    let caller = Caller {
        identity: &identity,
        keys: account,
        access: Access::Server,
    };
    let mut operations = vec![Operation::Create {
        group: group.to_owned(),
        parent: None,
    }];
    if shared {
        operations.push(Operation::Share {
            group: group.to_owned(),
            people: vec![],
            inside: vec![],
        });
    }
    let Planned::Ready(plan) = ring
        .plan(
            &mut OsRandom,
            caller,
            (&trust, 1),
            &operations,
            &People::new(),
        )
        .expect("plan")
    else {
        panic!("expected list creation")
    };
    let receipt = Changed {
        history: new_id(&mut OsRandom),
        position: 1,
        revision: None,
    };
    ring.done(&mut trust, *plan, &receipt);
    ring
}

/// The same private list after an account rotation, before and after the device renews it.
#[cfg(feature = "server")]
pub fn rotated_list(owner: &str, group: &str) -> (vault::KeyRing, vault::KeyRing) {
    use rsauth::vault::{
        Access, Caller, Changed, GroupState, Identity, KeyRing, Operation, OsRandom, OwnSlot,
        People, Planned, Trust, new_id,
    };

    let old = create_list(owner, group, false, &Keys::generate(&mut OsRandom));
    let current = keys();
    let slot = old
        .reseal(&mut OsRandom, &current)
        .expect("reseal")
        .pop()
        .expect("one list");
    let state = GroupState {
        id: slot.id,
        own: Some(OwnSlot {
            kid: slot.kid,
            sealed: slot.sealed,
            parent: slot.parent,
        }),
        headers: vec![],
        grant: None,
        slot: None,
        past: vec![],
        accepted: true,
        members: vec![],
        rest: None,
    };
    let identity = Identity::generate(&mut OsRandom, owner).expect("identity");
    let caller = Caller {
        identity: &identity,
        keys: &current,
        access: Access::Server,
    };
    let mut trust = Trust::new();
    let mut ring = KeyRing::new();
    let refused = ring
        .retry(caller, &mut trust, vec![(group.to_owned(), Some(state))])
        .expect("open resealed slot");
    assert!(refused.is_empty());
    assert!(ring.writing(&current, &trust, group).is_none());
    let due = ring.clone();
    let renew = Operation::Renew {
        group: group.to_owned(),
    };
    let Planned::Ready(plan) = ring
        .plan(&mut OsRandom, caller, (&trust, 1), &[renew], &People::new())
        .expect("renew")
    else {
        panic!("expected renewal")
    };
    ring.done(
        &mut trust,
        *plan,
        &Changed {
            history: new_id(&mut OsRandom),
            position: 2,
            revision: None,
        },
    );
    assert!(ring.writing(&current, &trust, group).is_some());
    (due, ring)
}
