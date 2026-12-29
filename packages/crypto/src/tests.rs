use rsauth::vault::{
    Current, FILE_HEADER_BYTES, Header, Identity, KeyRing, Keys, RecoveryKey, SEALED_CHUNK_BYTES,
    Slot, State, Trust,
};
use serde_json::json;

use super::*;

/// Deterministic bytes, so failures repeat.
fn source() -> impl FnMut(&mut [u8]) {
    let mut counter = 0u8;
    move |bytes: &mut [u8]| {
        for byte in bytes {
            counter = counter.wrapping_add(7);
            *byte = counter;
        }
    }
}

#[test]
fn a_record_opens_only_as_itself_and_with_its_key() {
    let mut random = source();
    let keys = Keys::generate(&mut random);
    let task = json!({ "id": "t1", "title": "Pay rent" });
    let envelope = seal(&keys, &mut random, "tasks", "t1", &task).expect("sealed");
    let data = serde_json::to_value(&envelope).expect("json");
    assert!(claims(&data) && !claims(&task));
    assert_eq!(parse(&data).expect("envelope"), envelope);
    assert_eq!(open(&keys, "tasks", "t1", &envelope), Ok(task));
    for (kind, id) in [("tasks", "t2"), ("labels", "t1")] {
        assert_eq!(open(&keys, kind, id, &envelope), Err(VaultError::Damaged));
    }
    let other = Keys::generate(&mut random);
    assert_eq!(
        open(&other, "tasks", "t1", &envelope),
        Err(VaultError::OtherKey)
    );
}

#[test]
fn an_envelope_holds_nothing_else() {
    let mut random = source();
    let keys = Keys::generate(&mut random);
    let envelope = seal(&keys, &mut random, "tasks", "t1", &json!({})).expect("sealed");
    let data = serde_json::to_value(&envelope).expect("json");
    let broken = |field: &str, value: Value| {
        let mut data = data.clone();
        data[field] = value;
        parse(&data).is_err()
    };
    assert!(broken("title", json!("Pay rent")));
    assert!(broken("kid", json!("short")));
    assert!(broken("sealed", json!("not base64url!")));
    assert!(broken("sealed", json!("AAAA")));
}

#[test]
fn a_shared_record_keeps_its_parts_apart() {
    let mut random = source();
    let (group, account) = (Keys::generate(&mut random), Keys::generate(&mut random));
    let view = json!({ "id": "t1", "projectId": "p1" });
    let own = json!({ "labels": ["l1"] });
    let shared = seal_part(&group, &mut random, Part::Shared, "tasks", "t1", &view);
    let mine = seal_part(&account, &mut random, Part::Own, "tasks", "t1", &own);
    let record = Shared {
        list: "p1".to_owned(),
        group: "g1".to_owned(),
        shared: shared.expect("sealed"),
        own: Some(mine.expect("sealed")),
    };
    let data = serde_json::to_value(&record).expect("json");
    assert!(claims(&data) && claims_shared(&data) && parse(&data).is_err());
    assert_eq!(parse_shared(&data).as_ref(), Ok(&record));
    let part = |keys, part, envelope| open_part(keys, part, "tasks", "t1", envelope);
    let own_part = record.own.as_ref().expect("own");
    assert_eq!(part(&group, Part::Shared, &record.shared), Ok(view));
    assert_eq!(part(&account, Part::Own, own_part), Ok(own));
    // Neither part passes for the other one, or for a record of the account.
    assert!(part(&group, Part::Own, &record.shared).is_err());
    assert!(open(&group, "tasks", "t1", &record.shared).is_err());

    for (field, value) in [
        ("title", json!("Pay rent")),
        ("list", json!(1)),
        ("own", json!({ "kid": "x" })),
    ] {
        let mut broken = data.clone();
        broken[field] = value;
        assert!(parse_shared(&broken).is_err(), "{field}");
    }
}

#[test]
fn a_file_is_bound_to_its_attachment() {
    let mut random = source();
    let keys = Keys::generate(&mut random);
    let mut sealer = seal_file(&keys, &mut random, "a1");
    let mut sealed = sealer.header().to_vec();
    sealed.extend(sealer.seal(b"hello", true).expect("sealed"));
    let size = sealed.len() as u64;
    assert_eq!(size, sealed_size(5));
    assert!(is_sealed_file(&sealed, sealed.len() as u64));
    assert!(!is_sealed_file(b"hello", 500) && !is_sealed_file(b"RSF1", 4));

    let (header, body) = sealed.split_at(FILE_HEADER_BYTES);
    assert!(body.len() < SEALED_CHUNK_BYTES);
    let opener = open_file(&keys, "a1", header, size).expect("opens");
    assert_eq!(opener.open(0, body).expect("chunk").as_slice(), b"hello");
    let other = open_file(&keys, "a2", header, size).expect("header");
    assert!(other.open(0, body).is_err());
}

#[test]
fn a_new_key_leads_to_every_key_it_replaced() {
    let mut random = source();
    let mut slots = |keys: &Keys| -> Vec<Slot> {
        let recovery = RecoveryKey::generate(&mut random);
        let id = rsauth::vault::new_id(&mut random);
        vec![
            keys.recovery(&mut random, &id, "Recovery key", &recovery)
                .expect("slot"),
        ]
    };
    let mut random = source();
    let keys: Vec<Keys> = (0..3).map(|_| Keys::generate(&mut random)).collect();
    let identity =
        Identity::generate(&mut random, "01890a5d-ac96-774b-bcce-b302099a8057").expect("identity");
    let trust = Trust::default();
    let mut header: Header = keys[0]
        .create(&mut random, &identity, slots(&keys[0]), None, 1)
        .expect("vault")
        .header();
    let mut retired = Vec::new();
    for pair in keys.windows(2) {
        let [old, new] = pair else { unreachable!() };
        let (rotation, next) = new
            .rotate(
                &mut random,
                Current {
                    keys: old,
                    header: &header,
                    seen: Some(header.epoch),
                },
                slots(new),
                State {
                    identity: &identity,
                    trust: &trust,
                    revision: header.epoch,
                },
                &KeyRing::new(),
                None,
            )
            .expect("rotated");
        retired.push(RetiredKey {
            kid: header.kid,
            epoch: header.epoch,
            next_kid: Some(next.kid.clone()),
            seal: Some(rotation.retired_seal),
            wrap: Some(rotation.retired_wrap),
        });
        header = next;
    }
    let found = older(&keys[2], &retired);
    let kids: Vec<_> = found.iter().map(|keys| *keys.kid().bytes()).collect();
    assert_eq!(kids, vec![*keys[1].kid().bytes(), *keys[0].kid().bytes()]);

    // A record that a server put in, or one of another key, leads nowhere.
    retired[1].seal = retired[0].seal.clone();
    assert!(older(&keys[2], &retired).is_empty());
    assert!(older(&keys[0], &retired).is_empty());
}
