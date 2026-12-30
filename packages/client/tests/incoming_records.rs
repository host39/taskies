use serde_json::{Value, json};
use taskies_client::{Answer, Api, BridgeError, BridgeResult, records, records::Cache};

mod support;

fn task(id: &str) -> Value {
    json!({"id":id, "title":"Milk", "projectId":"inbox", "createdAt":1, "updatedAt":2})
}

#[test]
fn invalid_replacements_leave_the_last_valid_copy_and_other_rows_intact() {
    use rsauth::vault::{Access, Keys};
    let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
    let keys = Keys::generate(&mut random);
    let mut cache = Cache::sealed(keys.clone(), vec![], Access::Server);
    let mut seal = |id: &str, data: &Value| {
        taskies_crypto::seal(&keys, &mut random, "tasks", id, data).expect("seal")
    };
    cache
        .pull(&json!({"cursor":1,"pull":[
            {"kind":"tasks", "id":"milk", "data":seal("milk", &task("milk")), "seq":1}
        ]}))
        .expect("initial page");
    for data in invalid_tasks() {
        cache
            .pull(&json!({"cursor":3,"pull":[
                {"kind":"tasks","id":"milk","data":seal("milk", &data),"seq":2},
                {"kind":"tasks","id":"second","data":seal("second", &task("second")),"seq":3}
            ]}))
            .expect("page");
        assert_eq!(cache.take_skipped(), 1);
        let rows = cache.records();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].data, Some(task("milk")));
        assert_eq!(rows[1].data, Some(task("second")));
    }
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
    use rsauth::vault::{Access, Keys};
    use taskies_crypto::{Part, Shared};
    let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
    let keys = Keys::generate(&mut random);
    let mut server = support::Server::new(keys.clone());
    let group = server.join("home");
    let private_group = server.create("private", false);
    let group_id = group.id.clone();
    let mut own = task("bread");
    own["projectId"] = json!("private");
    own["labels"] = json!(["mine"]);
    let parts =
        taskies_domain::sync::split(taskies_domain::sync::Kind::Tasks, &own).expect("split");
    let private = Shared {
        list: "private".into(),
        group: private_group.id,
        shared: taskies_crypto::seal_part(
            &private_group.keys,
            &mut random,
            Part::Shared,
            "tasks",
            "bread",
            &parts.shared,
        )
        .expect("seal"),
        own: Some(
            taskies_crypto::seal_part(
                &keys,
                &mut random,
                Part::Own,
                "tasks",
                "bread",
                &Value::Object(parts.own),
            )
            .expect("seal"),
        ),
    };
    let mut cache = Cache::sealed(keys, vec![], Access::Server);
    server.read(&mut cache).expect("round");
    let mut row = |id: &str, seq: i64, mut data: Value| {
        data["projectId"] = json!("home");
        let envelope = Shared {
            list: "home".into(),
            group: group_id.clone(),
            shared: taskies_crypto::seal_part(
                &group.keys,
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
    rows.push(json!({"kind":"tasks","id":"bread","seq":8,"data":private}));
    cache.pull(&json!({"cursor":8,"shares":[{"id":"home","role":"editor","owner":support::OWNER,"group":group_id}],"pull":rows})).expect("pull");
    assert_eq!(cache.take_skipped(), 5);
    let received = cache.records();
    assert_eq!(received.len(), 3);
    let bread = received[0].data.as_ref().expect("private");
    assert_eq!(bread["projectId"], "private");
    assert_eq!(bread["labels"], own["labels"]);
    let milk = received[1].data.as_ref().expect("initial milk");
    assert_eq!(milk["title"], "Milk");
    assert_eq!(milk["labels"], json!([]));
    assert_eq!(received[2].id, "second");
}

#[test]
fn attachment_metadata_in_the_cache_contains_no_file_key() {
    use rsauth::vault::{Access, Keys};

    let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
    let keys = Keys::generate(&mut random);
    let mut cache = Cache::sealed(keys.clone(), vec![], Access::Server);
    let attachment = json!({
        "id": "a1",
        "taskId": "t1",
        "name": "notes.txt",
        "mimeType": "text/plain",
        "size": 1,
        "sha256": "a".repeat(64),
        "createdAt": 1,
        "updatedAt": 1
    });
    let mut keyed = attachment.clone();
    keyed["key"] = json!(Keys::generate(&mut random).export().as_str());
    let sealed =
        taskies_crypto::seal(&keys, &mut random, "attachments", "a1", &keyed).expect("seal");
    cache
        .pull(&json!({ "cursor": 1, "pull": [
            { "kind": "attachments", "id": "a1", "data": sealed, "seq": 1 }
        ] }))
        .expect("pull");

    assert_eq!(cache.take_skipped(), 0);
    assert_eq!(cache.records()[0].data, Some(attachment));
}
