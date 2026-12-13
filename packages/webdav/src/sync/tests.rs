use serde_json::{Value, json};
use taskies_caldav::dav::{DavResponse, Multistatus};
use taskies_domain::sync::Kind;

use crate::layout::{file, folder, folders};
use crate::record::{decode, encode};
use crate::sync::{
    Fetched, Key, Method, Outgoing, Pending, State, StateItem, confirm, merge, plan, push, resolve,
};

const URL: &str = "https://dav.example.com/remote.php/dav/files/me/Taskies";

fn label(id: &str, name: &str) -> Value {
    json!({ "id": id, "name": name, "color": "red", "order": 0.0, "createdAt": 1, "updatedAt": 1 })
}

fn listing(entries: &[(&str, &str)]) -> Multistatus {
    let mut responses = vec![DavResponse {
        href: folder(URL, Kind::Labels),
        collection: true,
        ..DavResponse::default()
    }];
    responses.extend(entries.iter().map(|(href, etag)| DavResponse {
        href: (*href).to_owned(),
        etag: Some((*etag).to_owned()),
        ..DavResponse::default()
    }));
    Multistatus {
        responses,
        sync_token: None,
    }
}

fn known(href: &str, etag: &str, id: &str) -> State {
    let mut state = State {
        ready: true,
        ..State::default()
    };
    state.items.insert(
        href.to_owned(),
        StateItem {
            etag: etag.to_owned(),
            kind: Kind::Labels,
            id: id.to_owned(),
        },
    );
    state
}

#[test]
fn layout_keeps_ids_inside_the_folder() {
    assert_eq!(
        file(URL, Kind::TimeEntries, "a/../b c"),
        "/remote.php/dav/files/me/Taskies/timeEntries/a%2F..%2Fb%20c.json"
    );
    let made = folders(URL);
    assert_eq!(made[0], "/remote.php/dav/files/me/Taskies/");
    assert_eq!(made.len(), Kind::ALL.len() + 2);
    assert!(made.last().is_some_and(|href| href.ends_with("/files/")));
    assert_eq!(
        crate::blob(URL, ".."),
        "/remote.php/dav/files/me/Taskies/files/%2E%2E"
    );
}

#[test]
fn record_files_round_trip_and_are_checked() {
    let text = encode(Kind::Labels, &label("l1", "home"), 42);
    let record = decode(Kind::Labels, &text).expect("reads");
    assert_eq!(record.id, "l1");
    assert_eq!(record.updated_at, 42);
    // Another kind's folder, another format, or a record the apps would refuse.
    assert!(decode(Kind::Tasks, &text).is_err());
    assert!(
        decode(
            Kind::Labels,
            &text.replace("\"taskies\":1", "\"taskies\":2")
        )
        .is_err()
    );
    let spaced = encode(Kind::Labels, &label("l1", "two words"), 42);
    assert!(decode(Kind::Labels, &spaced).is_err());
    assert!(decode(Kind::Labels, "not json").is_err());
}

#[test]
fn plan_fetches_new_and_changed_files_and_removes_missing_ones() {
    let base = folder(URL, Kind::Labels);
    let same = format!("{base}same.json");
    let changed = format!("{base}changed.json");
    let gone = format!("{base}gone.json");
    let mut state = known(&same, "\"1\"", "same");
    state
        .items
        .extend(known(&changed, "\"1\"", "changed").items);
    state.items.extend(known(&gone, "\"1\"", "gone").items);
    let new = format!("{base}new.json");
    let other = format!("{base}notes.txt");
    let pull = plan(
        &state,
        URL,
        Kind::Labels,
        &listing(&[
            (&same, "\"1\""),
            (&changed, "\"2\""),
            (&new, "\"1\""),
            (&other, "\"1\""),
        ]),
    );
    assert_eq!(pull.fetch, vec![changed, new]);
    assert_eq!(pull.removed, vec![gone]);
}

#[test]
fn bare_and_quoted_etags_compare() {
    let href = format!("{}l1.json", folder(URL, Kind::Labels));
    let state = known(&href, "\"abc\"", "l1");
    let pull = plan(&state, URL, Kind::Labels, &listing(&[(&href, "abc")]));
    assert!(pull.fetch.is_empty());
}

#[test]
fn merge_stores_server_records_and_keeps_newer_local_ones() {
    let base = folder(URL, Kind::Labels);
    let fetched = |id: &str, at: i64| Fetched {
        kind: Kind::Labels,
        href: format!("{base}{id}.json"),
        etag: Some("\"9\"".to_owned()),
        body: Some(encode(Kind::Labels, &label(id, id), at)),
    };
    let pending = [
        Pending {
            kind: Kind::Labels,
            id: "mine".to_owned(),
            updated_at: Some(50),
        },
        Pending {
            kind: Kind::Labels,
            id: "theirs".to_owned(),
            updated_at: Some(5),
        },
    ];
    let pulled = merge(
        State::default(),
        &[
            fetched("mine", 10),
            fetched("theirs", 10),
            fetched("plain", 10),
        ],
        &[],
        &pending,
    );
    let put: Vec<&str> = pulled.put.iter().map(|record| record.id.as_str()).collect();
    assert_eq!(put, vec!["theirs", "plain"]);
    assert_eq!(
        pulled.dropped,
        vec![Key {
            kind: Kind::Labels,
            id: "theirs".to_owned()
        }]
    );
    // The local winner pushes against the server's new ETag.
    let (_, item) = pulled.state.find(Kind::Labels, "mine").expect("known");
    assert_eq!(item.etag, "\"9\"");
}

#[test]
fn a_local_deletion_stands_when_the_etag_was_unknown() {
    let href = format!("{}l1.json", folder(URL, Kind::Labels));
    let fetched = Fetched {
        kind: Kind::Labels,
        href: href.clone(),
        etag: Some("\"2\"".to_owned()),
        body: Some(encode(Kind::Labels, &label("l1", "l1"), 10)),
    };
    let deleted = [Pending {
        kind: Kind::Labels,
        id: "l1".to_owned(),
        updated_at: None,
    }];
    // Never got an ETag after the upload: the deletion goes ahead, against the new ETag.
    let pulled = merge(
        known(&href, "", "l1"),
        std::slice::from_ref(&fetched),
        &[],
        &deleted,
    );
    assert!(pulled.put.is_empty() && pulled.dropped.is_empty());
    let plan = push(
        &pulled.state,
        URL,
        &[Outgoing {
            kind: Kind::Labels,
            id: "l1".to_owned(),
            data: None,
            updated_at: 20,
        }],
    );
    assert_eq!(plan.requests[0].if_match.as_deref(), Some("\"2\""));
    // A known ETag that changed: the server's newer copy comes back.
    let pulled = merge(known(&href, "\"1\"", "l1"), &[fetched], &[], &deleted);
    assert_eq!(pulled.put.len(), 1);
}

#[test]
fn merge_deletes_removed_records_unless_changed_here() {
    let base = folder(URL, Kind::Labels);
    let kept = format!("{base}kept.json");
    let gone = format!("{base}gone.json");
    let mut state = known(&kept, "\"1\"", "kept");
    state.items.extend(known(&gone, "\"1\"", "gone").items);
    let pending = [Pending {
        kind: Kind::Labels,
        id: "kept".to_owned(),
        updated_at: Some(5),
    }];
    let pulled = merge(state, &[], &[kept, gone], &pending);
    assert_eq!(
        pulled.deleted,
        vec![Key {
            kind: Kind::Labels,
            id: "gone".to_owned()
        }]
    );
    assert!(pulled.state.items.is_empty());
}

#[test]
fn merge_skips_unreadable_files_until_they_change() {
    let href = format!("{}bad.json", folder(URL, Kind::Labels));
    let pulled = merge(
        State::default(),
        &[Fetched {
            kind: Kind::Labels,
            href: href.clone(),
            etag: Some("\"1\"".to_owned()),
            body: Some("{}".to_owned()),
        }],
        &[],
        &[],
    );
    assert_eq!(pulled.errors.len(), 1);
    assert!(pulled.put.is_empty());
    let again = plan(
        &pulled.state,
        URL,
        Kind::Labels,
        &listing(&[(&href, "\"1\"")]),
    );
    assert!(again.fetch.is_empty());
}

#[test]
fn push_plans_creates_updates_and_deletes() {
    let href = file(URL, Kind::Labels, "old");
    let state = known(&href, "\"1\"", "old");
    let changes = [
        Outgoing {
            kind: Kind::Labels,
            id: "new".to_owned(),
            data: Some(label("new", "new")),
            updated_at: 3,
        },
        Outgoing {
            kind: Kind::Labels,
            id: "old".to_owned(),
            data: None,
            updated_at: 3,
        },
        Outgoing {
            kind: Kind::Labels,
            id: "never".to_owned(),
            data: None,
            updated_at: 3,
        },
    ];
    let plan = push(&state, URL, &changes);
    assert_eq!(plan.requests.len(), 2);
    assert!(plan.requests[0].if_none_match);
    assert_eq!(plan.requests[0].href, file(URL, Kind::Labels, "new"));
    assert_eq!(plan.requests[1].method, Method::Delete);
    assert_eq!(plan.requests[1].if_match.as_deref(), Some("\"1\""));
    assert_eq!(plan.unchanged.len(), 1);

    let state = confirm(state, &plan.requests[0], Some("\"7\"".to_owned()));
    let state = confirm(state, &plan.requests[1], None);
    assert_eq!(state.items.len(), 1);
    assert_eq!(
        state
            .find(Kind::Labels, "new")
            .map(|(_, item)| item.etag.as_str()),
        Some("\"7\"")
    );
}

#[test]
fn resolve_lets_the_later_change_win() {
    let href = file(URL, Kind::Labels, "l1");
    let state = known(&href, "\"1\"", "l1");
    let local = Outgoing {
        kind: Kind::Labels,
        id: "l1".to_owned(),
        data: Some(label("l1", "mine")),
        updated_at: 20,
    };
    let request = push(&state, URL, std::slice::from_ref(&local)).requests[0].clone();
    let current = |at: i64| Fetched {
        kind: Kind::Labels,
        href: href.clone(),
        etag: Some("\"2\"".to_owned()),
        body: Some(encode(Kind::Labels, &label("l1", "theirs"), at)),
    };
    let older = resolve(state.clone(), &request, Some(&current(10)), &local);
    let retry = older.retry.expect("local wins");
    assert_eq!(retry.if_match.as_deref(), Some("\"2\""));
    let newer = resolve(state.clone(), &request, Some(&current(30)), &local);
    assert!(newer.retry.is_none());
    assert_eq!(
        newer.put.map(|record| record.data["name"].clone()),
        Some(json!("theirs"))
    );
    let gone = resolve(state, &request, None, &local);
    assert!(gone.retry.is_some_and(|retry| retry.if_none_match));
}
