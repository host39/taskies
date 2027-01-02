//! Known answers from etebase-rs (`src/crypto.rs`, `src/utils.rs` tests) and round trips through
//! the bodies a server stores and sends back.

use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_bytes::ByteBuf;

use crate::account::{self, NOT_INIT};
use crate::collection::{self, Details, Write};
use crate::crypto::{self, COLLECTION, Keys, MAIN};
use crate::sodium::{self, Hasher, KEY_SIZE};
use crate::wire::{self, Item};

const PASSWORD: &str = "SomePassword";
const KEY: &str = "Eq9b_rdbzeiU3P4sg5qN24KXbNgy8GgCeC74nFF99hI";
const SALT: &str = "6y7jUaojtLq6FISBWPjwXTeiYk5cTiz1oe6HVNGvn2E";

fn key() -> [u8; KEY_SIZE] {
    sodium::key(&sodium::unbase64(KEY).unwrap()).unwrap()
}

/// Not random: counts up, so tests are repeatable.
fn counter() -> impl FnMut(&mut [u8]) {
    let mut next = 1u8;
    move |buffer: &mut [u8]| {
        for byte in buffer {
            *byte = next;
            next = next.wrapping_add(1);
        }
    }
}

#[test]
fn derives_the_main_key() {
    let salt = sodium::unbase64(SALT).unwrap();
    assert_eq!(account::main_key(&salt, PASSWORD).unwrap(), key());
}

#[test]
fn derives_subkeys_and_macs() {
    let keys = Keys::new(&key(), COLLECTION);
    assert_eq!(
        sodium::base64(&keys.subkey(&[0; 32]).unwrap()),
        "4w-VCSTETv26JjVlVlD2VaACcb6aQSD2JbF-e89xnaA"
    );
    assert_eq!(
        sodium::base64(&keys.mac(&[0; 32])),
        "bz6eMZdAkIuiLUuFDiVwuH3IFs4hYkRfhzang_JzHr8"
    );
    let mut hasher = keys.hasher();
    hasher.update(&[0; 4]);
    assert_eq!(
        sodium::base64(&hasher.finish()),
        "y5nYZ75gDUna4bnaAHobXUlgQoTKOnueNW_KCYxcAg4"
    );
}

#[test]
fn hashes_with_length_prefixes() {
    let mut plain = Hasher::new(None);
    plain.update(&[0; 4]);
    plain.update_with_length(&[0; 8]);
    assert_eq!(
        sodium::base64(&plain.finish()),
        "P-Hpzo86RG6Ps4R1gGXmQrzmdJC2OotqqreKmB8G45A"
    );
    let mut keyed = Hasher::new(Some(&key()));
    keyed.update(&[0; 4]);
    keyed.update_with_length(&[0; 8]);
    assert_eq!(
        sodium::base64(&keyed.finish()),
        "rgL6d_XDiBfbzevFdtktc61XB5-PkS1uQ1cj5DgfFc8"
    );
}

#[test]
fn encrypts_deterministically() {
    let keys = Keys::new(&key(), COLLECTION);
    let input = [60u8; 64];
    for (length, expected) in [
        (0, "Jp5B3loU3qoohgvlOuiYcbEI1JUhHzwfKsqRRvR_KZFQWvJFn07eHg"),
        (1, "yeX7EzjL43RCN89Ch5RBjWkmIj4GwFNgKJhKYEmbn0Crgey8ScixVzk"),
        (
            2,
            "wq1YkcgH4XEkjRPb8A93Si6hVUdzekkx3Zi_RghmbPrnvdKHFAEp1oNk",
        ),
        (
            63,
            "wDkNMUPUFESxc0Kz0jqUrm6BnPu9OYOJn8VSMc_YjamfRkJi5CSHWZmv-Ps__dg5dwOR1gzIg56z4SUfyBSR9nVpF34DpgoFEs3E69B8GdnjANpTY6swRA2hGnue2jBzRTQrWjwYbA",
        ),
    ] {
        let sealed = keys
            .deterministic_encrypt(&input[..length])
            .expect("sealed fixture");
        assert_eq!(sodium::base64(&sealed), expected, "length {length}");
        assert_eq!(
            keys.deterministic_decrypt(&sealed).unwrap(),
            &input[..length]
        );
    }
}

#[test]
fn encrypts_and_detaches_tags() {
    let keys = Keys::new(&key(), COLLECTION);
    let mut fill = counter();
    let text = b"This Is Some Test Cleartext.";
    let sealed = keys
        .encrypt(text, b"ad", &mut fill)
        .expect("sealed fixture");
    assert_eq!(keys.decrypt(&sealed, b"ad").unwrap(), text);
    assert!(keys.decrypt(&sealed, b"other").is_err());
    let (tag, sealed) = keys
        .encrypt_detached(text, b"ad", &mut fill)
        .expect("sealed fixture");
    assert_eq!(keys.decrypt_detached(&sealed, &tag, b"ad").unwrap(), text);
}

#[test]
fn pads_like_padme() {
    assert_eq!(sodium::padding(2_343_242), 2_359_296);
    assert_eq!(sodium::padding(0), 1024);
    for length in [0, 1, 1023, 1024, 16_383, 16_384, 100_000] {
        let data = vec![7; length];
        let padded = sodium::pad(&data, sodium::padding(length));
        assert_eq!(sodium::unpad(&padded).unwrap(), data);
    }
    assert_eq!(sodium::pad(b"abc", 4), b"abc\x80");
    assert!(sodium::unpad(b"abc\x00").is_err());
}

#[derive(Deserialize)]
struct LoginIn {
    response: ByteBuf,
    signature: ByteBuf,
}

#[derive(Deserialize)]
struct SignedResponse {
    username: String,
    challenge: ByteBuf,
    host: String,
    action: String,
}

#[test]
fn signs_the_login_challenge() {
    let main = key();
    let body = account::login_body(&main, "alice", b"challenge", "ete.example");
    let login: LoginIn = wire::decode(&body).unwrap();
    let response: SignedResponse = wire::decode(&login.response).unwrap();
    assert_eq!(response.username, "alice");
    assert_eq!(response.challenge.as_slice(), b"challenge");
    assert_eq!(response.host, "ete.example");
    assert_eq!(response.action, "login");
    let public = crypto::login_key(&Keys::new(&main, MAIN).seed);
    let signature = Signature::from_slice(&login.signature).unwrap();
    VerifyingKey::from_bytes(&public)
        .unwrap()
        .verify(&login.response, &signature)
        .unwrap();
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignupIn {
    user: UserIn,
    salt: ByteBuf,
    login_pubkey: ByteBuf,
    pubkey: ByteBuf,
    encrypted_content: ByteBuf,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct UserIn {
    username: String,
    email: String,
    encrypted_content: Option<ByteBuf>,
}

#[derive(Serialize)]
struct LoginOutTest {
    token: String,
    user: UserIn,
}

#[test]
fn signs_up_and_reads_the_login() {
    let main = key();
    let mut fill = counter();
    let body = account::signup_body(&main, "alice", "alice@example.com", &[9; 32], &mut fill)
        .expect("sealed fixture");
    let signup: SignupIn = wire::decode(&body).unwrap();
    assert_eq!(signup.user.username, "alice");
    assert_eq!(signup.user.email, "alice@example.com");
    assert_eq!(signup.salt.as_slice(), &[9; 32]);
    assert_eq!(
        signup.login_pubkey.as_slice(),
        crypto::login_key(&Keys::new(&main, MAIN).seed)
    );
    assert_eq!(signup.pubkey.len(), 32);
    // The server answers with the content it was given.
    let answer = wire::encode(&LoginOutTest {
        token: "token".to_owned(),
        user: UserIn {
            username: "alice".to_owned(),
            email: "alice@example.com".to_owned(),
            encrypted_content: Some(signup.encrypted_content),
        },
    });
    let session = account::read_login(&main, &answer).unwrap();
    assert_eq!(session.token, "token");
    assert_eq!(session.username, "alice");
    // The counter filled the account key first.
    assert_eq!(
        session.account_key,
        core::array::from_fn(|index| index as u8 + 1)
    );
    let wrong = [1; KEY_SIZE];
    assert!(account::read_login(&wrong, &answer).is_err());
}

#[test]
fn reads_refusals() {
    #[derive(Serialize)]
    struct Body {
        code: &'static str,
        detail: &'static str,
    }
    let body = wire::encode(&Body {
        code: NOT_INIT,
        detail: "User not properly init",
    });
    assert_eq!(account::read_refusal(&body).unwrap().code, NOT_INIT);
    assert!(account::read_refusal(b"not msgpack").is_none());
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CollectionInTest {
    collection_type: ByteBuf,
    collection_key: ByteBuf,
    item: Item,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CollectionOutTest {
    collection_type: ByteBuf,
    collection_key: ByteBuf,
    access_level: u32,
    stoken: String,
    item: Item,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListOutTest {
    data: Vec<CollectionOutTest>,
    stoken: String,
    done: bool,
    removed_memberships: Vec<Removed>,
}

#[derive(Serialize)]
struct Removed {
    uid: String,
}

#[derive(Deserialize)]
struct BatchIn {
    items: Vec<Item>,
}

#[derive(Serialize)]
struct ItemsOutTest {
    data: Vec<Item>,
    stoken: String,
    done: bool,
}

/// A list as the server stores it, from `collection/`.
fn stored_list(account_key: &[u8; KEY_SIZE]) -> (CollectionInTest, String) {
    let mut fill = counter();
    let details = Details {
        name: "Errands",
        color: Some("#ff0000"),
        mtime: 1,
    };
    let (made, key) = collection::create_body(account_key, details, &mut fill).unwrap();
    let stored: CollectionInTest = wire::decode(&made.body).unwrap();
    assert_eq!(stored.item.uid, made.uid);
    assert_eq!(stored.item.content.uid, made.etag);
    assert_eq!(stored.item.etag, None);
    assert_eq!(sodium::base64(&stored.collection_key), key);
    (stored, key)
}

fn listing(stored: CollectionInTest, access_level: u32) -> Vec<u8> {
    wire::encode(&ListOutTest {
        data: vec![CollectionOutTest {
            collection_type: stored.collection_type,
            collection_key: stored.collection_key,
            access_level,
            stoken: "s1".to_owned(),
            item: stored.item,
        }],
        stoken: "s1".to_owned(),
        done: true,
        removed_memberships: vec![Removed {
            uid: "gone".to_owned(),
        }],
    })
}

#[test]
fn makes_and_lists_task_lists() {
    let account_key = [3; KEY_SIZE];
    let (stored, key) = stored_list(&account_key);
    let uid = stored.item.uid.clone();
    let lists = collection::read_lists(&account_key, &listing(stored, 1)).unwrap();
    assert_eq!(lists.stoken.as_deref(), Some("s1"));
    assert!(lists.done);
    assert_eq!(lists.removed, ["gone"]);
    let [list] = lists.lists.as_slice() else {
        panic!("one list");
    };
    assert_eq!(list.uid, uid);
    assert_eq!(list.name, "Errands");
    assert_eq!(list.color.as_deref(), Some("#ff0000"));
    assert_eq!(list.key, key);
    assert!(!list.read_only);
    assert_eq!(list.error, None);
    // Another account's key opens nothing.
    let (stored, _) = stored_list(&account_key);
    let other = collection::read_lists(&[4; KEY_SIZE], &listing(stored, 0)).unwrap();
    assert!(
        other.lists.is_empty(),
        "the type uid differs, so the list is skipped"
    );
}

#[test]
fn renames_task_lists() {
    let account_key = [3; KEY_SIZE];
    let (mut stored, key) = stored_list(&account_key);
    let mut fill = counter();
    let account = account::account_keys(&account_key);
    let list_keys =
        crate::item::collection_keys(&account, &stored.collection_key, &stored.collection_type)
            .unwrap();
    let keys = crate::item::keys(&list_keys, &stored.item).unwrap();
    let metadata = rmpv::Value::Map(vec![
        (rmpv::Value::from("name"), rmpv::Value::from("Errands")),
        (rmpv::Value::from("color"), rmpv::Value::from("#ff0000")),
        (
            rmpv::Value::from("description"),
            rmpv::Value::from("Shared shopping list"),
        ),
        (
            rmpv::Value::from("custom"),
            rmpv::Value::Binary(vec![1, 2, 3]),
        ),
    ]);
    stored.item.content =
        crate::item::seal(&keys, &stored.item.uid, &metadata, &[], false, &mut fill).unwrap();
    let details = Details {
        name: "Shopping",
        color: None,
        mtime: 2,
    };
    let source = collection::read_lists(&account_key, &listing(stored.clone(), 1))
        .unwrap()
        .lists[0]
        .sealed_item
        .clone()
        .unwrap();
    let etag = stored.item.content.uid.clone();
    let upload =
        collection::update_body(&account_key, &key, &source, details, false, &mut fill).unwrap();
    let batch: BatchIn = wire::decode(&upload.body).unwrap();
    let item = batch.items.into_iter().next().unwrap();
    assert_eq!(item.etag.as_deref(), Some(etag.as_str()));
    assert_eq!(item.content.uid, upload.etag);
    let updated = crate::item::meta(&keys, &item).unwrap();
    let decoded: rmpv::Value = wire::decode(&updated).unwrap();
    assert_eq!(
        decoded["description"].as_str(),
        Some("Shared shopping list")
    );
    assert_eq!(decoded["custom"], rmpv::Value::Binary(vec![1, 2, 3]));
    stored.item = item;
    let lists = collection::read_lists(&account_key, &listing(stored, 2)).unwrap();
    assert_eq!(lists.lists[0].name, "Shopping");
    assert_eq!(lists.lists[0].color.as_deref(), Some("#ff0000"));
}

const TODO: &str =
    "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:t1\r\nSUMMARY:Milk\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";

fn written(account_key: &[u8; KEY_SIZE], key: &str, write: Write) -> (Item, String) {
    let mut fill = counter();
    let upload = collection::item_body(account_key, key, write, &mut fill).unwrap();
    let batch: BatchIn = wire::decode(&upload.body).unwrap();
    let item = batch.items.into_iter().next().unwrap();
    assert_eq!(item.uid, upload.uid);
    assert_eq!(item.content.uid, upload.etag);
    (item, upload.uid)
}

fn page(items: Vec<Item>) -> Vec<u8> {
    wire::encode(&ItemsOutTest {
        data: items,
        stoken: "i1".to_owned(),
        done: true,
    })
}

#[test]
fn writes_reads_and_deletes_tasks() {
    let account_key = [3; KEY_SIZE];
    let (_, key) = stored_list(&account_key);
    let write = Write {
        uid: None,
        etag: None,
        content: Some(TODO),
        name: "t1",
        mtime: 5,
    };
    let (item, uid) = written(&account_key, &key, write);
    assert_eq!(item.etag, None);
    let read = collection::read_items(&account_key, &key, &page(vec![item.clone()])).unwrap();
    assert_eq!(read.stoken.as_deref(), Some("i1"));
    let entry = &read.items[0];
    assert_eq!(entry.uid, uid);
    assert_eq!(entry.etag, item.content.uid);
    assert_eq!(entry.content.as_deref(), Some(TODO));
    assert!(!entry.deleted);
    assert_eq!(entry.error, None);
    let single = collection::read_item(&account_key, &key, &wire::encode(&item)).unwrap();
    assert_eq!(&single, entry);

    let delete = Write {
        uid: Some(&uid),
        etag: Some(&entry.etag),
        content: None,
        name: "t1",
        mtime: 6,
    };
    let (gone, _) = written(&account_key, &key, delete);
    assert_eq!(gone.etag.as_deref(), Some(entry.etag.as_str()));
    let read = collection::read_items(&account_key, &key, &page(vec![gone])).unwrap();
    assert!(read.items[0].deleted);
    assert_eq!(read.items[0].content, None);
    assert_eq!(read.items[0].error, None);
}

#[test]
fn reports_changed_items() {
    let account_key = [3; KEY_SIZE];
    let (_, key) = stored_list(&account_key);
    let write = Write {
        uid: None,
        etag: None,
        content: Some(TODO),
        name: "t1",
        mtime: 5,
    };
    let (mut item, _) = written(&account_key, &key, write);
    let last = item.content.meta.len() - 1;
    item.content.meta[last] ^= 1;
    let read = collection::read_items(&account_key, &key, &page(vec![item])).unwrap();
    assert!(read.items[0].error.is_some());
    assert_eq!(read.items[0].content, None);
}

#[test]
fn reads_items_in_several_chunks() {
    let account_key = [3; KEY_SIZE];
    let account = Keys::new(&account_key, crypto::ACCOUNT);
    let (stored, _) = stored_list(&account_key);
    let collection_keys =
        crate::item::collection_keys(&account, &stored.collection_key, &stored.collection_type)
            .unwrap();
    let mut item = Item {
        uid: "abcdefghijklmnopqrstuvwx".to_owned(),
        version: 1,
        ..Item::default()
    };
    let keys = crate::item::keys(&collection_keys, &item).unwrap();
    let mut fill = counter();
    // Two parts stored in reverse, then the index chunk that puts them in order.
    let index = wire::encode(&(vec![1usize, 0],));
    let parts: [&[u8]; 3] = [b"world", b"hello ", &index];
    for part in parts {
        let padded = sodium::pad(part, sodium::padding(part.len()));
        item.content.chunks.push((
            sodium::base64(&keys.mac(part)),
            Some(ByteBuf::from(
                keys.encrypt(&padded, &[], &mut fill)
                    .expect("sealed fixture"),
            )),
        ));
    }
    let hash = crate::item::revision_hash(&keys, &item.uid, &item.content).unwrap();
    let meta = wire::encode(&wire::Meta::default());
    let padded = sodium::pad(&meta, meta.len() + 1);
    let (tag, sealed) = keys
        .encrypt_detached(&padded, &hash, &mut fill)
        .expect("sealed fixture");
    item.content.uid = sodium::base64(&tag);
    item.content.meta = ByteBuf::from(sealed);
    let entry = crate::item::read(&collection_keys, &item);
    assert_eq!(entry.error, None);
    assert_eq!(entry.content.as_deref(), Some("hello world"));
    // A chunk swapped for another breaks the metadata MAC.
    item.content.chunks.swap(0, 1);
    assert!(crate::item::read(&collection_keys, &item).error.is_some());
}
