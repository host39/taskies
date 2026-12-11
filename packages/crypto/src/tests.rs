use serde_json::{Value, json};

use crate::blob;
use crate::encoding::encode;
use crate::envelope::{Envelope, PADDING};
use crate::error::CryptoError;
use crate::key::DataKey;
use crate::keyring::Keyring;

/// A fixed stream of bytes: distinct per call, the same every run.
fn source() -> impl FnMut(&mut [u8]) {
    let mut counter: u8 = 0;
    move |bytes: &mut [u8]| {
        for byte in bytes.iter_mut() {
            counter = counter.wrapping_add(37);
            *byte = counter;
        }
    }
}

fn hex(value: &str) -> Vec<u8> {
    (0..value.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&value[index..index + 2], 16).expect("hex"))
        .collect()
}

/// A data key and the "off" keyring of its key id.
struct Created {
    key: DataKey,
    keyring: Keyring,
}

fn created() -> Created {
    let mut source = source();
    let key = DataKey::generate(&mut source);
    let keyring = Keyring::off(&key, &encode(&[9; 16]), 1000, &mut source).expect("off");
    Created { key, keyring }
}

fn task() -> Value {
    json!({ "id": "t1", "projectId": "inbox", "title": "Pay rent", "createdAt": 1, "updatedAt": 2 })
}

// Known answers from the crates' specifications.

#[test]
fn xchacha20poly1305_matches_the_draft_vector() {
    // draft-irtf-cfrg-xchacha-03, appendix A.3.1.
    let key: [u8; 32] = hex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f")
        .try_into()
        .expect("key");
    let nonce: [u8; 24] = hex("404142434445464748494a4b4c4d4e4f5051525354555657")
        .try_into()
        .expect("nonce");
    let aad = hex("50515253c0c1c2c3c4c5c6c7");
    let message = b"Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.";
    let expected = hex(concat!(
        "bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb",
        "731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b452",
        "2f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff9",
        "21f9664c97637da9768812f615c68b13b52e",
        "c0875924c1c7987947deafd8780acf49"
    ));
    let mut fixed = |bytes: &mut [u8]| bytes.copy_from_slice(&nonce);
    let (_, sealed) = DataKey::new(key).seal(&mut fixed, message, &aad);
    assert_eq!(sealed, expected);
    let opened = DataKey::new(key)
        .open(&nonce, &expected, &aad)
        .expect("opened");
    assert_eq!(opened, message);
}

// Keyring

#[test]
fn an_off_keyring_verifies_with_its_key() {
    let created = created();
    created.keyring.check().expect("shape");
    created.keyring.verify(&created.key).expect("sealed");
    assert_eq!(
        created.keyring.verify(&DataKey::new([7; 32])),
        Err(CryptoError::Forged)
    );
}

#[test]
fn the_keyring_round_trips_as_json() {
    let created = created();
    let json = serde_json::to_value(&created.keyring).expect("json");
    assert_eq!(json["updatedAt"], 1000);
    assert_eq!(json["kid"], encode(&[9; 16]));
    let back: Keyring = serde_json::from_value(json).expect("parsed");
    assert_eq!(back, created.keyring);
}

#[test]
fn the_seal_catches_any_change() {
    let created = created();
    let mut later = created.keyring.clone();
    later.updated_at += 1;
    assert_eq!(later.verify(&created.key), Err(CryptoError::Forged));
    let mut other = created.keyring.clone();
    other.kid = encode(&[8; 16]);
    assert_eq!(other.verify(&created.key), Err(CryptoError::Forged));
}

#[test]
fn check_refuses_malformed_keyrings() {
    let created = created();
    let broken = |change: fn(&mut Keyring)| {
        let mut keyring = created.keyring.clone();
        change(&mut keyring);
        keyring.check().is_err()
    };
    assert!(broken(|k| k.id = "other".to_owned()));
    assert!(broken(|k| k.v = 2));
    assert!(broken(|k| k.kid = "short".to_owned()));
    assert!(broken(|k| k.seal.tag = "AAAA".to_owned()));
    assert!(Keyring::off(&created.key, "short", 1, &mut source()).is_err());
    let mut json = serde_json::to_value(&created.keyring).expect("json");
    json["enabled"] = json!(false);
    assert!(serde_json::from_value::<Keyring>(json).is_err());
}

// Records

#[test]
fn records_round_trip() {
    let created = created();
    let kid = &created.keyring.kid;
    let envelope = Envelope::seal(
        &created.key,
        kid,
        "tasks",
        "t1",
        &task(),
        None,
        &mut source(),
    )
    .expect("sealed");
    let json = serde_json::to_value(&envelope).expect("json");
    assert_eq!(json["e2ee"], 1);
    assert!(json.get("size").is_none());
    let parsed = Envelope::parse("tasks", &json).expect("parsed");
    assert_eq!(
        parsed
            .open(&created.key, kid, "tasks", "t1")
            .expect("opened"),
        task()
    );
}

#[test]
fn ciphertexts_are_padded_and_do_not_contain_the_plaintext() {
    let created = created();
    let envelope = Envelope::seal(
        &created.key,
        &created.keyring.kid,
        "tasks",
        "t1",
        &task(),
        None,
        &mut source(),
    )
    .expect("sealed");
    let ct = crate::encoding::decode(&envelope.ct, "ct").expect("ct");
    assert_eq!((ct.len() - 16) % PADDING, 0);
    assert!(!String::from_utf8_lossy(&ct).contains("Pay rent"));
}

#[test]
fn a_ciphertext_cannot_move_to_another_record() {
    let created = created();
    let kid = &created.keyring.kid;
    let envelope = Envelope::seal(
        &created.key,
        kid,
        "tasks",
        "t1",
        &task(),
        None,
        &mut source(),
    )
    .expect("sealed");
    assert_eq!(
        envelope.open(&created.key, kid, "tasks", "t2"),
        Err(CryptoError::Damaged)
    );
    assert_eq!(
        envelope.open(&created.key, kid, "labels", "t1"),
        Err(CryptoError::Damaged)
    );
}

#[test]
fn records_need_the_right_key() {
    let created = created();
    let kid = &created.keyring.kid;
    let envelope = Envelope::seal(
        &created.key,
        kid,
        "tasks",
        "t1",
        &task(),
        None,
        &mut source(),
    )
    .expect("sealed");
    assert_eq!(
        envelope.open(&DataKey::new([5; 32]), kid, "tasks", "t1"),
        Err(CryptoError::Damaged)
    );
    let other_kid = crate::encoding::encode(&[1; 16]);
    assert_eq!(
        envelope.open(&created.key, &other_kid, "tasks", "t1"),
        Err(CryptoError::OtherKey)
    );
    let mut swapped = envelope.clone();
    swapped.kid = other_kid.clone();
    assert_eq!(
        swapped.open(&created.key, &other_kid, "tasks", "t1"),
        Err(CryptoError::Damaged)
    );
}

#[test]
fn tampered_records_fail() {
    let created = created();
    let kid = &created.keyring.kid;
    let envelope = Envelope::seal(
        &created.key,
        kid,
        "tasks",
        "t1",
        &task(),
        None,
        &mut source(),
    )
    .expect("sealed");
    let mut ct = crate::encoding::decode(&envelope.ct, "ct").expect("ct");
    ct[0] ^= 1;
    let tampered = Envelope {
        ct: crate::encoding::encode(&ct),
        ..envelope.clone()
    };
    assert_eq!(
        tampered.open(&created.key, kid, "tasks", "t1"),
        Err(CryptoError::Damaged)
    );
    let mut nonce = crate::encoding::decode(&envelope.nonce, "nonce").expect("nonce");
    nonce[0] ^= 1;
    let renonced = Envelope {
        nonce: crate::encoding::encode(&nonce),
        ..envelope
    };
    assert_eq!(
        renonced.open(&created.key, kid, "tasks", "t1"),
        Err(CryptoError::Damaged)
    );
}

#[test]
fn envelope_shapes_are_checked() {
    let created = created();
    let kid = &created.keyring.kid;
    let sealed = |kind: &str, size: Option<u64>| {
        serde_json::to_value(
            Envelope::seal(&created.key, kid, kind, "a1", &task(), size, &mut source())
                .expect("sealed"),
        )
        .expect("json")
    };
    assert!(Envelope::parse("attachments", &sealed("attachments", Some(60))).is_ok());
    assert!(Envelope::parse("attachments", &sealed("attachments", None)).is_err());
    assert!(Envelope::parse("tasks", &sealed("tasks", Some(60))).is_err());
    let mut extra = sealed("tasks", None);
    extra["title"] = json!("leak");
    assert!(Envelope::parse("tasks", &extra).is_err());
    let mut version = sealed("tasks", None);
    version["e2ee"] = json!(2);
    assert!(Envelope::parse("tasks", &version).is_err());
    let mut nonce = sealed("tasks", None);
    nonce["nonce"] = json!("AAAA");
    assert!(Envelope::parse("tasks", &nonce).is_err());
    let mut padded = sealed("tasks", None);
    padded["ct"] = json!("not base64url!");
    assert!(Envelope::parse("tasks", &padded).is_err());
    assert!(Envelope::claims(&sealed("tasks", None)));
    assert!(!Envelope::claims(&task()));
}

// Files

#[test]
fn files_round_trip_and_bind_their_id() {
    let created = created();
    let kid = &created.keyring.kid;
    let bytes = b"%PDF-1.7 a file".to_vec();
    let sealed = blob::seal(&created.key, kid, "a1", &bytes, &mut source());
    assert_eq!(sealed.len() as u64, blob::sealed_size(bytes.len() as u64));
    assert!(blob::is_sealed(&sealed));
    assert_eq!(
        blob::open(&created.key, kid, "a1", &sealed).expect("opened"),
        bytes
    );
    assert_eq!(
        blob::open(&created.key, kid, "a2", &sealed),
        Err(CryptoError::Damaged)
    );
    let mut tampered = sealed.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 1;
    assert_eq!(
        blob::open(&created.key, kid, "a1", &tampered),
        Err(CryptoError::Damaged)
    );
    assert_eq!(
        blob::open(&created.key, kid, "a1", &bytes),
        Err(CryptoError::Damaged)
    );
}

#[test]
fn keys_export_and_import() {
    let key = DataKey::new([4; 32]);
    let text = key.export();
    assert_eq!(
        DataKey::import(&text).expect("imported").bytes(),
        key.bytes()
    );
    assert!(DataKey::import("short").is_err());
    assert_eq!(format!("{key:?}"), "DataKey(..)");
}
