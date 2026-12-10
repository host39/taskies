use serde_json::{Value, json};

use crate::blob;
use crate::envelope::{Envelope, PADDING};
use crate::error::CryptoError;
use crate::kdf::{self, KdfParams};
use crate::key::DataKey;
use crate::keyring::Keyring;
use crate::recovery;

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

const PASSPHRASE: &str = "correct horse battery";

fn created() -> crate::Created {
    Keyring::create(PASSPHRASE, 1000, &mut source()).expect("created")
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

#[test]
fn argon2id_matches_the_rfc_vector() {
    // RFC 9106, section 5.3: the crate this module derives keys with.
    use argon2::{Algorithm, Argon2, AssociatedData, ParamsBuilder, Version};
    let params = ParamsBuilder::new()
        .m_cost(32)
        .t_cost(3)
        .p_cost(4)
        .output_len(32)
        .data(AssociatedData::new(&[4; 12]).expect("ad"))
        .build()
        .expect("params");
    let argon = Argon2::new_with_secret(&[3; 8], Algorithm::Argon2id, Version::V0x13, params)
        .expect("argon2");
    let mut out = [0u8; 32];
    argon
        .hash_password_into(&[1; 32], &[2; 16], &mut out)
        .expect("hashed");
    assert_eq!(
        out.to_vec(),
        hex("0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659")
    );
}

// Keyring

#[test]
fn a_new_keyring_unlocks_with_the_passphrase_and_the_recovery_key() {
    let created = created();
    created.keyring.check().expect("well-formed");
    assert!(created.keyring.enabled);
    assert_eq!(created.keyring.id, "keyring");
    let kdf = &created.keyring.passphrase.as_ref().expect("wrap").kdf;
    assert_eq!(
        (kdf.alg.as_str(), kdf.m, kdf.t, kdf.p),
        ("argon2id", 65536, 10, 1)
    );
    let unlocked = created.keyring.unlock(PASSPHRASE).expect("unlocked");
    assert_eq!(unlocked.bytes(), created.key.bytes());
    let recovered = created
        .keyring
        .recover(&created.recovery)
        .expect("recovered");
    assert_eq!(recovered.bytes(), created.key.bytes());
}

#[test]
fn a_wrong_passphrase_or_recovery_key_fails() {
    let created = created();
    assert_eq!(
        created.keyring.unlock("correct horse battery!").map(|_| ()),
        Err(CryptoError::WrongPassphrase)
    );
    let other = recovery::format(&DataKey::new([9; 32]));
    assert_eq!(
        created.keyring.recover(&other).map(|_| ()),
        Err(CryptoError::WrongRecoveryKey)
    );
}

#[test]
fn short_passphrases_are_refused() {
    assert_eq!(
        Keyring::create("short", 1, &mut source()).map(|_| ()),
        Err(CryptoError::WeakPassphrase(12))
    );
}

#[test]
fn the_keyring_round_trips_as_json() {
    let created = created();
    let json = serde_json::to_value(&created.keyring).expect("json");
    assert_eq!(json["updatedAt"], 1000);
    assert!(json["passphrase"]["kdf"]["salt"].is_string());
    let back: Keyring = serde_json::from_value(json).expect("parsed");
    assert_eq!(back, created.keyring);
}

#[test]
fn the_seal_catches_any_change() {
    let created = created();
    created.keyring.verify(&created.key).expect("verifies");
    let mut changed = created.keyring.clone();
    changed.updated_at += 1;
    assert_eq!(changed.verify(&created.key), Err(CryptoError::Forged));
    let mut flipped = created.keyring.clone();
    flipped.enabled = false;
    flipped.passphrase = None;
    flipped.recovery = None;
    assert_eq!(flipped.verify(&created.key), Err(CryptoError::Forged));
    assert_eq!(
        created.keyring.verify(&DataKey::new([7; 32])),
        Err(CryptoError::Forged)
    );
}

#[test]
fn changed_kdf_parameters_fail_to_unlock() {
    let created = created();
    let mut changed = created.keyring.clone();
    if let Some(wrap) = changed.passphrase.as_mut() {
        wrap.kdf.t = 9;
    }
    assert_eq!(
        changed.unlock(PASSPHRASE).map(|_| ()),
        Err(CryptoError::WrongPassphrase)
    );
}

#[test]
fn kdf_parameters_outside_the_range_are_refused() {
    let mut params = KdfParams::generate(&mut source());
    params.check().expect("defaults");
    for (m, t, p) in [
        (1024, 3, 1),
        (1024 * 1024, 3, 1),
        (65536, 0, 1),
        (65536, 33, 1),
        (65536, 3, 5),
    ] {
        params.m = m;
        params.t = t;
        params.p = p;
        assert!(params.check().is_err(), "{m} {t} {p}");
        assert!(params.derive(PASSPHRASE).is_err());
    }
    let mut other = KdfParams::generate(&mut source());
    other.alg = "scrypt".to_owned();
    assert!(other.check().is_err());
    let mut salt = KdfParams::generate(&mut source());
    salt.salt = "AAAA".to_owned();
    assert!(salt.check().is_err());
}

#[test]
fn the_kdf_is_deterministic_per_salt() {
    let mut params = KdfParams::generate(&mut source());
    params.m = kdf::MIN_MEMORY;
    params.t = 1;
    let one = params.derive(PASSPHRASE).expect("key");
    assert_eq!(params.derive(PASSPHRASE).expect("key").bytes(), one.bytes());
    assert_ne!(
        params.derive("another passphrase").expect("key").bytes(),
        one.bytes()
    );
    params.salt = crate::encoding::encode(&[0; 16]);
    assert_ne!(params.derive(PASSPHRASE).expect("key").bytes(), one.bytes());
}

#[test]
fn rewrap_changes_the_passphrase_and_keeps_the_key() {
    let created = created();
    let next = created
        .keyring
        .rewrap(&created.key, "a new long passphrase", 2000, &mut source())
        .expect("rewrapped");
    assert_eq!(next.kid, created.keyring.kid);
    assert_eq!(next.recovery, created.keyring.recovery);
    assert_eq!(next.updated_at, 2000);
    assert!(next.unlock(PASSPHRASE).is_err());
    let key = next.unlock("a new long passphrase").expect("unlocked");
    assert_eq!(key.bytes(), created.key.bytes());
    assert!(next.recover(&created.recovery).is_ok());
    assert!(
        created
            .keyring
            .rewrap(
                &DataKey::new([1; 32]),
                "a new long passphrase",
                2000,
                &mut source()
            )
            .is_err()
    );
}

#[test]
fn changes_are_later_than_the_keyring_even_with_a_clock_behind() {
    let created = created();
    let behind = created.keyring.updated_at - 500;
    let rewrapped = created
        .keyring
        .rewrap(
            &created.key,
            "another long passphrase",
            behind,
            &mut source(),
        )
        .expect("rewrapped");
    assert_eq!(rewrapped.updated_at, created.keyring.updated_at + 1);
    rewrapped.verify(&created.key).expect("sealed");
    let disabled = rewrapped
        .disable(&created.key, behind, &mut source())
        .expect("disabled");
    assert_eq!(disabled.updated_at, rewrapped.updated_at + 1);
    let later = created
        .keyring
        .disable(&created.key, 9000, &mut source())
        .expect("disabled");
    assert_eq!(later.updated_at, 9000);
}

#[test]
fn disable_needs_the_key_and_drops_the_wraps() {
    let created = created();
    let off = created
        .keyring
        .disable(&created.key, 3000, &mut source())
        .expect("disabled");
    off.check().expect("well-formed");
    assert!(!off.enabled);
    assert!(off.passphrase.is_none() && off.recovery.is_none());
    off.verify(&created.key).expect("sealed by the key");
    assert!(off.unlock(PASSPHRASE).is_err());
    assert!(
        created
            .keyring
            .disable(&DataKey::new([1; 32]), 3000, &mut source())
            .is_err()
    );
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
    assert!(broken(|k| k.recovery = None));
    assert!(broken(|k| k.enabled = false));
    assert!(broken(|k| k.seal.tag = "AAAA".to_owned()));
    let json = json!({ "id": "keyring", "v": 1, "enabled": false, "kid": "x", "extra": 1 });
    assert!(serde_json::from_value::<Keyring>(json).is_err());
}

// Recovery key

#[test]
fn recovery_keys_round_trip_and_forgive_typing() {
    let key = DataKey::new([0xab; 32]);
    let text = recovery::format(&key);
    let groups: Vec<&str> = text.split('-').collect();
    assert_eq!(groups.len(), 11);
    assert!(groups[..10].iter().all(|group| group.len() == 5));
    assert_eq!(recovery::parse(&text).expect("parsed").bytes(), key.bytes());
    let typed = text
        .to_lowercase()
        .replace('-', " ")
        .replace('0', "o")
        .replace('1', "l");
    assert_eq!(
        recovery::parse(&typed).expect("parsed").bytes(),
        key.bytes()
    );
}

#[test]
fn recovery_key_typos_are_caught_by_the_checksum() {
    let text = recovery::format(&DataKey::new([0xab; 32]));
    let mut chars: Vec<char> = text.chars().collect();
    chars[3] = if chars[3] == 'A' { 'B' } else { 'A' };
    let typo: String = chars.into_iter().collect();
    assert_eq!(
        recovery::parse(&typo).map(|_| ()),
        Err(CryptoError::RecoveryTypo)
    );
    assert_eq!(
        recovery::parse(&text[..text.len() - 6]).map(|_| ()),
        Err(CryptoError::RecoveryTypo)
    );
    assert_eq!(
        recovery::parse("not a key!").map(|_| ()),
        Err(CryptoError::RecoveryTypo)
    );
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

mod vault {
    use rsauth::vault::{
        DataKey as VaultKey, Header, Keys, Kid, RecoveryKey, Secret, VaultError, unlock,
    };

    use super::*;
    use crate::legacy::{KeyringScheme, slots};

    const PASSPHRASE_SLOT: &str = "11111111-1111-4111-8111-111111111111";
    const RECOVERY_SLOT: &str = "22222222-2222-4222-8222-222222222222";

    /// A keyring moved into a vault the way a device does it: same key, same key id.
    fn moved() -> (crate::Created, Header) {
        let created = created();
        let keyring = &created.keyring;
        let slots = slots(
            keyring,
            PASSPHRASE_SLOT.to_owned(),
            RECOVERY_SLOT.to_owned(),
        )
        .expect("slots");
        let keys = Keys::new(
            VaultKey::new(*created.key.bytes()),
            Kid::parse(&keyring.kid).expect("kid"),
        );
        let header = keys.create(slots, 1).expect("vault").header();
        (created, header)
    }

    #[test]
    fn keyring_wraps_unlock_the_vault_with_the_old_secrets() {
        let (created, header) = moved();
        let schemes: [&dyn rsauth::vault::Legacy; 1] = [&KeyringScheme];
        let keys = unlock(
            &header,
            PASSPHRASE_SLOT,
            &Secret::Passphrase(PASSPHRASE),
            None,
            &schemes,
        )
        .expect("passphrase");
        let expected = format!("{}.{}", created.keyring.kid, created.key.export());
        assert_eq!(keys.export().as_str(), expected);
        let recovery = RecoveryKey::parse(&created.recovery).expect("recovery key");
        let keys = unlock(
            &header,
            RECOVERY_SLOT,
            &Secret::RecoveryKey(&recovery),
            None,
            &schemes,
        )
        .expect("recovery");
        assert_eq!(keys.export().as_str(), expected);
    }

    #[test]
    fn wrong_secrets_and_mismatched_kinds_fail() {
        let (_, header) = moved();
        let schemes: [&dyn rsauth::vault::Legacy; 1] = [&KeyringScheme];
        let wrong = unlock(
            &header,
            PASSPHRASE_SLOT,
            &Secret::Passphrase("not the passphrase at all"),
            None,
            &schemes,
        );
        assert!(matches!(wrong, Err(VaultError::WrongSecret)));
        let mismatched = unlock(
            &header,
            RECOVERY_SLOT,
            &Secret::Passphrase(PASSPHRASE),
            None,
            &schemes,
        );
        assert!(matches!(mismatched, Err(VaultError::WrongSecret)));
        // Without the handler, the scheme is unknown.
        let unknown = unlock(
            &header,
            PASSPHRASE_SLOT,
            &Secret::Passphrase(PASSPHRASE),
            None,
            &[],
        );
        assert!(matches!(unknown, Err(VaultError::UnknownScheme(_))));
    }

    #[test]
    fn an_off_keyring_verifies_with_its_key() {
        let created = created();
        let off = Keyring::off(&created.key, &created.keyring.kid, 5, &mut source()).expect("off");
        assert!(!off.enabled);
        off.check().expect("shape");
        off.verify(&created.key).expect("sealed");
        assert!(off.verify(&DataKey::new([1; 32])).is_err());
    }
}
