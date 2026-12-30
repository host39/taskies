//! A device writes sealed records. Paired edits must leave them readable by a fresh device.
use axum::{Router, http::StatusCode};
use rsauth::vault::{Access, Keys, OsRandom};
use serde_json::{Value, json};
use taskies_client::records::Cache;
use taskies_tools::Put;
use uuid::Uuid;

use crate::helpers::testing::{
    PASSWORD, call, create_managed_vault, listen, opaque_app, opaque_sign_up, reach, read_groups,
};

const SYNC: &str = "/api/v1/sync";
const SERVER: &str = "https://plan.example.org";
const REMOTE: &str = "01934567-89ab-7cde-8fab-123456789abc";
const LABEL: &str = "01934567-89ab-7cde-8fab-123456789ab2";

struct Account {
    app: Router,
    token: String,
    keys: Keys,
    server: taskies_mcp::client::Server,
    group: String,
    list_keys: Keys,
    device: Cache,
}

impl Account {
    async fn managed(list: &str) -> Self {
        let app = opaque_app().await;
        let token = opaque_sign_up(&app, "owner", PASSWORD).await;
        let keys = create_managed_vault(&app, &token).await;
        let (group, list_keys) = private_list(&app, &token, &keys, Access::Server, list).await;
        let server = reach(listen(&app).await);
        let device = fresh_cache(&server, &token, &keys, Access::Server).await;
        Self {
            app,
            token,
            server,
            group,
            list_keys,
            device,
            keys,
        }
    }

    async fn post(&self, path: &str, body: Value) -> Value {
        let response = call(&self.app, "POST", path, Some(&self.token), Some(body)).await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.body);
        response.body
    }

    async fn push(&self, puts: &[Put]) -> Value {
        let push = self
            .device
            .changes(puts, &mut OsRandom)
            .expect("device writes");
        let saved = self.post(SYNC, json!({"push":push})).await;
        assert_eq!(saved["rejected"], json!([]));
        assert_eq!(
            saved["accepted"].as_array().expect("accepted").len(),
            puts.len()
        );
        saved
    }

    async fn read(&mut self) -> Value {
        let page = self.post(SYNC, json!({})).await;
        for row in page["pull"].as_array().expect("records") {
            if row["data"].is_null() {
                continue;
            }
            if matches!(
                row["kind"].as_str(),
                Some("projects" | "sections" | "tasks")
            ) {
                let record =
                    taskies_crypto::parse_shared(&row["data"]).expect("sealed list record");
                assert_eq!(record.group, self.group);
            } else {
                taskies_crypto::parse(&row["data"]).expect("sealed account record");
            }
        }
        self.device = fresh_cache(&self.server, &self.token, &self.keys, Access::Server).await;
        assert!(!self.device.pull(&page).expect("device read"));
        assert_eq!(self.device.waiting(), 0);
        assert_eq!(self.device.take_skipped(), 0);
        page
    }

    fn opened(&self, id: &str) -> Value {
        self.device
            .records()
            .into_iter()
            .find(|row| row.id == id)
            .and_then(|row| row.data)
            .expect("opened record")
    }
}

fn put(kind: &str, data: Value) -> Put {
    Put {
        kind: kind.into(),
        id: data["id"].as_str().expect("id").into(),
        updated_at: data["updatedAt"].as_i64().expect("updatedAt"),
        data: Some(data),
    }
}

fn sequence(response: &Value, id: &str) -> i64 {
    response["accepted"]
        .as_array()
        .expect("accepted")
        .iter()
        .find(|row| row["id"] == id)
        .and_then(|row| row["seq"].as_i64())
        .expect("accepted sequence")
}

fn target(id: &str) -> Value {
    json!({"id":id, "server":SERVER, "remoteId":REMOTE})
}

#[tokio::test]
async fn paired_edits_respect_the_link_and_keep_the_conflict_and_device_copy_sealed() {
    let mut account = Account::managed("training").await;
    let seed = account
        .push(&[
            put(
                "tasks",
                json!({"id":"cycle","projectId":"training","title":"Cycle","priority":1,
                    "labels":["tag"], "otherApp":{"keep":true}, "createdAt":20,"updatedAt":20}),
            ),
            put(
                "timeEntries",
                json!({"id":"ride","taskId":"cycle","startedAt":20,"endedAt":120,
                    "note":"Recorded","createdAt":20,"updatedAt":120}),
            ),
            put(
                "labels",
                json!({"id":"tag","name":"Transit","color":"","createdAt":20,"updatedAt":20}),
            ),
        ])
        .await;
    let mut base = sequence(&seed, "cycle");
    let mut link = target("cycle");
    link["base"] = json!(base);
    link["createdAt"] = json!(20);
    let linked = account.post(SYNC, json!({"pairedLink":link})).await;
    base = sequence(&linked, "cycle");
    let before = account.read().await;
    let wrong = json!({"pairedTitle":{"id":"cycle","server":SERVER,"remoteId":LABEL,"base":base,"title":"Other"}});
    let refused = call(
        &account.app,
        "POST",
        SYNC,
        Some(&account.token),
        Some(wrong),
    )
    .await;
    assert_eq!(refused.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(refused.body["code"], "TITLE_SYNC_UNAVAILABLE");
    assert_eq!(account.read().await, before);

    let label = json!({"id":"tag","base":sequence(&seed,"tag"),"taskId":"cycle","taskBase":base,
        "server":SERVER,"remoteTask":REMOTE,"remoteLabel":LABEL,"linked":true});
    let saved = account.post("/api/v1/sync/paired-label", label).await;
    assert!(sequence(&saved, "tag") > sequence(&seed, "tag"));
    let times = account
        .post("/api/v1/sync/paired-time", target("cycle"))
        .await;
    assert_eq!(times["data"]["entries"][0]["note"], "Recorded");
    let original = base;
    for (action, field, value) in [
        ("pairedTitle", "title", json!("Ride")),
        ("pairedNotes", "notes", json!("Private note")),
        (
            "pairedPlanning",
            "planning",
            json!({"field":"priority","priority":2}),
        ),
        ("pairedCompletion", "done", json!(true)),
    ] {
        let mut edit = target("cycle");
        edit["base"] = json!(base);
        edit[field] = value;
        let saved = account.post(SYNC, json!({(action):edit})).await;
        let next = sequence(&saved, "cycle");
        assert!(next > base);
        base = next;
    }
    let page = account.read().await;
    let task = account.opened("cycle");
    assert_eq!(task["title"], "Ride");
    assert_eq!(task["notes"], "Private note");
    assert_eq!(task["priority"], 2);
    assert!(task["completedAt"].is_i64());
    assert_eq!(task["otherApp"]["keep"], true);
    assert_eq!(account.opened("tag")["links"][0]["id"], LABEL);
    let stale = json!({"pairedTitle":{"id":"cycle","server":SERVER,"remoteId":REMOTE,"base":original,"title":"Late"}});
    let conflict = account.post(SYNC, stale).await;
    let row = page["pull"]
        .as_array()
        .expect("page")
        .iter()
        .find(|row| row["id"] == "cycle")
        .expect("task");
    assert_eq!(conflict["rejected"][0]["current"]["data"], row["data"]);
    assert_eq!(conflict["rejected"][0]["current"]["seq"], base);
    assert_eq!(account.read().await, page);
    let removed = account
        .post(
            SYNC,
            json!({"pairedDelete":{"target":target("cycle"),"base":base}}),
        )
        .await;
    let proof = account
        .post(SYNC, json!({"pairedDeletionState":target("cycle")}))
        .await;
    assert_eq!(proof["pull"][0]["seq"], sequence(&removed, "cycle"));
    assert!(proof["pull"][0]["data"].is_null());
}

#[tokio::test]
async fn device_tombstones_prove_only_the_selected_link_and_prevent_creation_replay() {
    let mut account = Account::managed("work").await;
    account
        .push(&[put(
            "projects",
            json!({"id":"work","name":"Work","createdAt":10,"updatedAt":10}),
        )])
        .await;
    let create = json!({"pairedCreate":{"projectId":"work","title":"Private task","server":SERVER,
        "peerUserId":"5dd911bc-59fa-450f-8b10-d472dd0316ec","remoteId":REMOTE}});
    let saved = account.post(SYNC, create.clone()).await;
    assert_eq!(account.post(SYNC, create.clone()).await, saved);
    let id = saved["accepted"][0]["id"].as_str().expect("task id");
    account.read().await;
    let task = account.opened(id);
    assert_eq!(task["title"], "Private task");
    let proof = json!({"pairedDeletionState":target(id)});
    let live = account.post(SYNC, proof.clone()).await;
    assert_eq!(live["pull"][0]["data"], json!({"id":id}));
    let deleted = account
        .push(&[Put {
            kind: "tasks".into(),
            id: id.into(),
            data: None,
            updated_at: task["updatedAt"].as_i64().expect("updated") + 1,
        }])
        .await;
    let after = account.read().await;
    let tombstone = account.post(SYNC, proof.clone()).await;
    assert_eq!(tombstone["pull"][0]["seq"], sequence(&deleted, id));
    assert!(tombstone["pull"][0]["data"].is_null());
    assert_eq!(account.post(SYNC, proof).await, tombstone);
    let mut other = target(id);
    other["remoteId"] = json!(LABEL);
    let missing = account
        .post(SYNC, json!({"pairedDeletionState":other}))
        .await;
    assert_eq!(missing["pull"], json!([]));
    let retry = call(
        &account.app,
        "POST",
        SYNC,
        Some(&account.token),
        Some(create),
    )
    .await;
    assert_eq!(retry.body["code"], "PAIRED_CREATE_CONFLICT");
    assert_eq!(account.read().await, after);
}

#[tokio::test]
async fn managed_occurrence_retries_keep_one_receipt_and_undo_survives_an_old_retry() {
    let mut account = Account::managed("training").await;
    let task = json!({"id":"run","projectId":"training","title":"Run","createdAt":10,"updatedAt":10,
        "due":{"date":"2026-12-20","time":null},"recurrence":{"rule":"FREQ=DAILY","fromCompletion":false},
        "links":[{"app":"milestones","server":SERVER,"id":REMOTE}]});
    let saved = account.push(&[put("tasks", task)]).await;
    // One device goes offline with the original schedule and a clock ahead of the server.
    account.read().await;
    let mut old = account.opened("run");
    old["updatedAt"] = json!(253_402_300_799_000_i64);
    let stale = account
        .device
        .changes(&[put("tasks", old)], &mut OsRandom)
        .expect("offline edit");
    assert_eq!(stale[0]["base"], sequence(&saved, "run"));

    let path = "/api/v1/tasks/run/occurrence";
    let id = Uuid::new_v4();
    let mark = json!({"id":id,"base":sequence(&saved,"run"),"local":"2026-12-20T08:30:00"});
    let first = account.post(path, mark.clone()).await;
    assert_eq!(first["summary"]["total"], 1);
    assert_eq!(account.post(path, mark.clone()).await, first);
    let get = call(&account.app, "GET", path, Some(&account.token), None).await;
    assert_eq!(get.body, first);
    account.read().await;
    let mut edited = account.opened("run");
    assert_eq!(edited["due"]["date"], "2026-12-21");
    assert_eq!(edited["occurrenceReceipt"]["summary"], first["summary"]);

    // A device saves only the fields it understands. The receipt is server-owned.
    edited
        .as_object_mut()
        .expect("task")
        .remove("occurrenceReceipt");
    edited["notes"] = json!("Bring water");
    edited["updatedAt"] = json!(edited["updatedAt"].as_i64().expect("time") + 1);
    let changed = account.push(&[put("tasks", edited)]).await;
    let latest = sequence(&changed, "run");
    assert!(latest > first["seq"].as_i64().expect("first revision"));
    let expected = json!({"seq":latest,"summary":first["summary"]});
    let current = call(&account.app, "GET", path, Some(&account.token), None).await;
    assert_eq!(current.body, expected);

    let conflict = account.post(SYNC, json!({"push":stale})).await;
    assert_eq!(conflict["accepted"], json!([]));
    assert_eq!(conflict["rejected"][0]["reason"], "conflict");
    assert_eq!(conflict["rejected"][0]["current"]["seq"], latest);
    let current = taskies_crypto::parse_shared(&conflict["rejected"][0]["current"]["data"])
        .expect("sealed conflict");
    assert_eq!(current.group, account.group);
    assert_eq!(account.post(path, mark.clone()).await, expected);
    let undo = account
        .post(path, json!({"id":Uuid::new_v4(),"base":latest,"undo":id}))
        .await;
    assert_eq!(undo["summary"]["total"], 0);
    assert_eq!(account.post(path, mark).await, undo);
    account.read().await;
    let reopened = account.opened("run");
    assert_eq!(reopened["due"]["date"], "2026-12-20");
    assert_eq!(reopened["notes"], "Bring water");
    assert_eq!(reopened["occurrenceReceipt"]["summary"], undo["summary"]);
}

#[tokio::test]
async fn an_envelope_with_another_task_inside_cannot_be_edited() {
    let account = Account::managed("work").await;
    let seed = account.push(&[Put {
        kind:"tasks".into(), id:"selected".into(), updated_at:10,
        data:Some(json!({"id":"other","projectId":"work","title":"Private","createdAt":10,"updatedAt":10,
            "links":[{"app":"milestones","server":SERVER,"id":REMOTE}]})),
    }]).await;
    let before = account.post(SYNC, json!({})).await;
    let edit = json!({"pairedTitle":{"id":"selected","base":sequence(&seed,"selected"),"title":"Changed",
        "server":SERVER,"remoteId":REMOTE}});
    let refused = call(&account.app, "POST", SYNC, Some(&account.token), Some(edit)).await;
    assert!(refused.status.is_client_error(), "{}", refused.body);
    assert_eq!(account.post(SYNC, json!({})).await, before);
}

async fn fresh_cache(
    server: &taskies_mcp::client::Server,
    token: &str,
    keys: &Keys,
    access: Access,
) -> Cache {
    let mut device = Cache::sealed(keys.clone(), vec![], access);
    device
        .read_keys(server, token)
        .await
        .expect("read list keys");
    device
}

pub(super) async fn device_for(app: &Router, token: &str, list: &str) -> Cache {
    let keys = taskies_crypto::testing::keys();
    private_list(app, token, &keys, Access::EndToEnd, list).await;
    fresh_cache(&reach(listen(app).await), token, &keys, Access::EndToEnd).await
}

async fn private_list(
    app: &Router,
    token: &str,
    keys: &Keys,
    access: Access,
    list: &str,
) -> (String, Keys) {
    use rsauth::vault::{Caller, Operation, People, Planned, Sharing};

    let get = async |path: &str| {
        let response = call(app, "GET", path, Some(token), None).await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.body);
        response.body
    };
    let me = get("/api/auth/me").await;
    let owner = me["data"]["id"].as_str().expect("owner");
    let sharing: Sharing =
        serde_json::from_value(get("/api/auth/sharing").await["data"].clone()).expect("sharing");
    let (identity, mut trust) = sharing.open(keys, owner, 0, access).expect("identity");
    let caller = Caller {
        identity: &identity,
        keys,
        access,
    };
    let group = taskies_crypto::list_group(owner, list);
    let operation = Operation::Create {
        group: group.clone(),
        parent: None,
    };
    let (mut ring, revision) = read_groups(app, token, caller, &mut trust).await;
    let planned = ring
        .plan(
            &mut OsRandom,
            caller,
            (&trust, revision),
            &[operation],
            &People::new(),
        )
        .expect("create list key");
    let Planned::Ready(plan) = planned else {
        panic!("expected private list")
    };
    let saved = call(
        app,
        "POST",
        "/api/v1/lists/keys",
        Some(token),
        Some(json!({ "keys": plan.request(), "lists": [list] })),
    )
    .await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    let receipt = serde_json::from_value(saved.body["data"].clone()).expect("group change");
    ring.done(&mut trust, *plan, &receipt);
    let held = ring.group(&group).expect("committed list");
    assert!(held.header().is_none());
    (group, held.keys().clone())
}

#[tokio::test]
async fn paired_routes_preserve_a_private_tasks_list_key() {
    use taskies_crypto::{Part, Shared, open_part, parse_shared, seal_part};
    use taskies_domain::sync::{Kind, Parts, join_incoming, split};

    let account = Account::managed("training").await;
    let group = account.group.clone();
    let keys = &account.list_keys;
    let row = |kind: Kind, id: &str, data: Value| {
        let mut parts = split(kind, &data).expect("list record");
        if kind == Kind::Projects {
            parts.own.insert("group".into(), json!(group));
        }
        let kind = kind.as_str();
        let data = Shared {
            list: "training".into(),
            group: group.clone(),
            shared: seal_part(keys, &mut OsRandom, Part::Shared, kind, id, &parts.shared)
                .expect("list part"),
            own: Some(
                seal_part(
                    &account.keys,
                    &mut OsRandom,
                    Part::Own,
                    kind,
                    id,
                    &Value::Object(parts.own),
                )
                .expect("owner part"),
            ),
        };
        json!({"kind":kind,"id":id,"data":data,"updatedAt":20})
    };
    let links = json!([{"app":"milestones","server":SERVER,"id":REMOTE}]);
    let project = row(
        Kind::Projects,
        "training",
        json!({"id":"training","name":"Training","createdAt":20,"updatedAt":20}),
    );
    let task = row(
        Kind::Tasks,
        "cycle",
        json!({"id":"cycle","projectId":"training","title":"Cycle","createdAt":20,"updatedAt":20}),
    );
    let seed = account.post(SYNC, json!({"push":[project,task]})).await;
    assert_eq!(seed["rejected"], json!([]));
    let mut base = sequence(&seed, "cycle");
    for (action, field, value) in [
        ("pairedLink", "createdAt", json!(20)),
        ("pairedTitle", "title", json!("Ride")),
        ("pairedNotes", "notes", json!("Private note")),
        (
            "pairedPlanning",
            "planning",
            json!({"field":"schedule","start":null,"due":"2027-01-10"}),
        ),
        ("pairedCompletion", "done", json!(true)),
    ] {
        let mut edit = target("cycle");
        edit["base"] = json!(base);
        edit[field] = value;
        let saved = account.post(SYNC, json!({(action):edit})).await;
        let next = sequence(&saved, "cycle");
        assert!(next > base, "{action}");
        let page = account.post(SYNC, json!({"cursor":base})).await;
        let updated = &page["pull"][0];
        assert_eq!(updated["seq"], next);
        let record = parse_shared(&updated["data"]).expect("list envelope");
        assert_eq!(record.list, "training");
        assert_eq!(record.group, group);
        let shared =
            open_part(keys, Part::Shared, "tasks", "cycle", &record.shared).expect("list data");
        assert!(shared["links"].is_null() || shared["links"] == json!([]));
        let own = open_part(
            &account.keys,
            Part::Own,
            "tasks",
            "cycle",
            &record.own.expect("owner part"),
        )
        .expect("private data");
        assert_eq!(own["links"], links);
        let decoded = join_incoming(
            Kind::Tasks,
            "cycle",
            &record.list,
            Parts {
                shared,
                own: own.as_object().expect("private fields").clone(),
            },
        )
        .expect("device reads the edited task");
        match action {
            "pairedTitle" => assert_eq!(decoded["title"], "Ride"),
            "pairedNotes" => assert_eq!(decoded["notes"], "Private note"),
            "pairedPlanning" => assert_eq!(decoded["due"]["date"], "2027-01-10"),
            "pairedCompletion" => assert!(decoded["completedAt"].is_i64()),
            _ => assert_eq!(decoded["links"], links),
        }
        base = next;
    }
    account
        .push(&[put(
            "timeEntries",
            json!({"id":"ride","taskId":"cycle","startedAt":20,
        "endedAt":120,"note":"Recorded","createdAt":20,"updatedAt":120}),
        )])
        .await;
    let time = account
        .post("/api/v1/sync/paired-time", target("cycle"))
        .await;
    assert_eq!(time["data"]["entries"][0]["note"], "Recorded");
    let removed = account
        .post(
            SYNC,
            json!({"pairedDelete":{"target":target("cycle"),"base":base}}),
        )
        .await;
    let proof = account
        .post(SYNC, json!({"pairedDeletionState":target("cycle")}))
        .await;
    assert_eq!(proof["pull"][0]["seq"], sequence(&removed, "cycle"));
    assert!(proof["pull"][0]["data"].is_null());
}
