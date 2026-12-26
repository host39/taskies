use serde_json::json;
use taskies_client::records::Cache;
use taskies_tools::Put;

#[test]
fn moves_and_deletes_keep_the_joined_list_the_tool_read() {
    use rsauth::vault::{Access, Caller, Group, Identity, Keys, Seat, Trust, new_id};

    let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
    let keys = Keys::generate(&mut random);
    let account = new_id(&mut random);
    let identity = Identity::generate(&mut random, &account).expect("identity");
    let group_id = new_id(&mut random);
    let seat = Seat {
        account,
        key: identity.public(),
        manager: true,
    };
    let caller = Caller {
        identity: &identity,
        keys: &keys,
        access: Access::Server,
    };
    let (group, _) =
        Group::create(&mut random, caller, &mut Trust::new(), &group_id, &[seat]).expect("group");
    let mut cache = Cache::sealed(keys, vec![], Access::Server);
    cache.pull(&json!({"shares":[{"id":"home","role":"editor","group":group_id},{"id":"work","role":"owner"}]})).expect("shares");
    cache.hold(group);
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
    for (seq, row) in (1..).zip(&mut rows) {
        row["seq"] = json!(seq);
    }
    cache
        .pull(&json!({"pull":rows}))
        .expect("loaded shared rows");
    assert_eq!(cache.records().len(), 3);
    let puts = [
        put("tasks", "a", Some(json!({"id":"a","projectId":"work"}))),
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
}
