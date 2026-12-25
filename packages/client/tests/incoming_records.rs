use serde_json::{Value, json};
use taskies_client::records::Cache;

fn task(id: &str) -> Value {
    json!({"id":id, "title":"Milk", "projectId":"home", "createdAt":1, "updatedAt":2})
}

#[test]
fn invalid_replacements_leave_the_last_valid_copy_and_other_rows_intact() {
    let mut cache = Cache::plain();
    cache
        .pull(&json!({"cursor":1,"pull":[
            {"kind":"tasks", "id":"milk", "data":task("milk"), "seq":1}
        ]}))
        .expect("initial page");
    for data in invalid_tasks() {
        cache
            .pull(&json!({"cursor":3,"pull":[
                {"kind":"tasks","id":"milk","data":data,"seq":2},
                {"kind":"tasks","id":"second","data":task("second"),"seq":3}
            ]}))
            .expect("page");
        assert_eq!(cache.take_skipped(), 1);
        let rows = cache.records();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].data, Some(task("milk")));
        assert_eq!(rows[1].data, Some(task("second")));
    }
}

#[test]
fn plain_shared_tasks_keep_private_fields_only_for_the_owner() {
    let mut cache = Cache::plain();
    let mut shared = task("milk");
    shared["labels"] = json!(["mine"]);
    let mut own = task("bread");
    own["projectId"] = json!("private");
    own["labels"] = json!(["mine"]);
    cache
        .pull(
            &json!({"cursor":2,"shares":[{"id":"home","role":"editor"}],"pull":[
                {"kind":"tasks", "id":"milk", "data":shared, "seq":1},
                {"kind":"tasks", "id":"bread", "data":own, "seq":2}
            ]}),
        )
        .expect("page");
    let rows = cache.records();
    assert_eq!(rows[0].data, Some(own));
    assert_eq!(rows[1].data.as_ref().expect("milk")["labels"], json!([]));
}

fn invalid_tasks() -> [Value; 5] {
    let mut incomplete = task("milk");
    incomplete.as_object_mut().expect("task").remove("title");
    let mut invalid = task("milk");
    invalid["labels"] = json!(false);
    let mut unknown = task("milk");
    unknown["links"] = json!([{"app":"unknown","id":"one","server":"https://example.com"}]);
    let mut recurrence = task("milk");
    recurrence["due"] = json!({"date":"2026-10-01","time":null});
    recurrence["recurrence"] = json!({"rule":"FREQ=NOT_A_FREQUENCY","fromCompletion":false});
    [incomplete, invalid, unknown, recurrence, task("other")]
}

#[test]
fn encrypted_list_checks_the_same_rows_before_replacing_valid_data() {
    use rsauth::vault::{DataKey, Identity, Keys, Kid, Seat, Trust};
    use taskies_crypto::{Part, Shared};

    const MEMBER: &str = "018f0000-0000-7000-8000-000000000002";
    let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
    let keys = Keys::new(DataKey::new([9; 32]), Kid::new([9; 16]));
    let identity = Identity::generate(&mut random, MEMBER).expect("member");
    let seat = Seat {
        account: MEMBER.into(),
        key: identity.public(),
        manager: true,
    };
    let group_id = rsauth::vault::new_id(&mut random);
    let (group, _) = identity
        .create_group(&mut random, &keys, &mut Trust::new(), &group_id, &[seat])
        .expect("group");
    let mut cache = Cache::sealed(keys, vec![]);
    cache.hold(group.clone());
    let mut row = |id: &str, seq: i64, data: Value| {
        let envelope = Shared {
            list: "home".into(),
            group: group_id.clone(),
            shared: taskies_crypto::seal_part(
                group.keys(),
                &mut random,
                Part::Shared,
                "tasks",
                id,
                &data,
            )
            .expect("seal"),
            own: None,
        };
        json!({"kind":"tasks","id":id,"seq":seq,"data":envelope})
    };
    let mut milk = task("milk");
    milk["labels"] = json!(["mine"]);
    let mut rows = vec![row("milk", 1, milk)];
    for (seq, data) in (2..).zip(invalid_tasks()) {
        rows.push(row("milk", seq, data));
    }
    rows.push(row("second", 7, task("second")));
    cache.pull(&json!({"cursor":7,"shares":[{"id":"home","role":"editor","owner":"other","group":group_id}],"pull":rows})).expect("pull");
    assert_eq!(cache.take_skipped(), 5);
    let received = cache.records();
    assert_eq!(received.len(), 2);
    let milk = received[0].data.as_ref().expect("initial milk");
    assert_eq!(milk["title"], "Milk");
    assert_eq!(milk["labels"], json!([]));
    assert_eq!(received[1].id, "second");
}
