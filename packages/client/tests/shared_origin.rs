use serde_json::json;
use taskies_client::{Answer, Api, BridgeError, BridgeResult, records, records::Cache};
use taskies_tools::Put;

mod support;

#[test]
fn moves_and_deletes_keep_the_joined_list_the_tool_read() {
    use rsauth::vault::{Access, Keys};
    let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
    let keys = Keys::generate(&mut random);
    let mut server = support::Server::new(keys.clone());
    let group = server.join("home");
    server.create("work", false);
    let group_id = group.id.clone();
    let mut cache = Cache::sealed(keys, vec![], Access::Server);
    cache.pull(&json!({"shares":[{"id":"home","role":"editor","owner":support::OWNER,"group":group_id},{"id":"work","role":"owner"}]})).expect("shares");
    server.read(&mut cache).expect("round");
    let put = |kind: &str, id: &str, data| Put {
        kind: kind.to_owned(),
        id: id.to_owned(),
        data,
        updated_at: 4,
    };
    let rows = [
        put(
            "tasks",
            "a",
            Some(json!({"id":"a","projectId":"home","title":"First","createdAt":1,"updatedAt":1})),
        ),
        put(
            "tasks",
            "b",
            Some(json!({"id":"b","projectId":"work","title":"Second","createdAt":1,"updatedAt":2})),
        ),
        put(
            "sections",
            "c",
            Some(json!({"id":"c","projectId":"home","name":"Today","createdAt":1,"updatedAt":3})),
        ),
    ];
    let mut rows = cache.changes(&rows, &mut random).expect("seal");
    let first = taskies_crypto::parse_shared(&rows[0]["data"]).expect("shared");
    assert_eq!(first.shared.kid, group.keys.kid().to_string());
    for (seq, row) in (1..).zip(&mut rows) {
        row["seq"] = json!(seq);
    }
    cache
        .pull(&json!({"pull":rows}))
        .expect("loaded shared rows");
    assert_eq!(cache.records().len(), 3);
    let puts = [
        put(
            "tasks",
            "a",
            Some(json!({"id":"a","projectId":"work","title":"First","createdAt":1,"updatedAt":4})),
        ),
        put("tasks", "b", None),
        put("sections", "c", None),
        put(
            "tasks",
            "new",
            Some(json!({"id":"new","projectId":"home","title":"New","createdAt":4,"updatedAt":4})),
        ),
    ];
    let changes = cache.changes(&puts, &mut random).expect("push");
    assert_eq!(changes[0]["sourceList"], "home");
    assert!(changes[1].get("sourceList").is_none());
    assert_eq!(changes[2]["sourceList"], "home");
    assert!(changes[3].get("sourceList").is_none());
    cache
        .pull(&json!({"shares":[{"id":"home","owner":support::OWNER,"role":"viewer"}]}))
        .expect("viewer");
    for i in [0, 2, 3] {
        assert!(matches!(
            cache.changes(&puts[i..=i], &mut random),
            Err(BridgeError::Refused(_))
        ));
    }
    // A revocation can arrive before its tombstones. Only the owner's task remains
    // visible, and the previous member rows still require a writable source.
    cache
        .pull(&json!({"shares":[],"pull":[]}))
        .expect("revoked");
    let records = cache.records();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].id, "b");
    for i in [0, 2, 3] {
        assert!(matches!(
            cache.changes(&puts[i..=i], &mut random),
            Err(BridgeError::Refused(_))
        ));
    }
    cache
        .pull(&json!({"shares":[{"id":"home","owner":support::OWNER,"role":"editor"}],"pull":[]}))
        .expect("restored");
    assert_eq!(cache.records().len(), 3);
    assert_eq!(
        cache.changes(&puts, &mut random).expect("restored")[0]["sourceList"],
        "home"
    );
}
