//! The routes of shared lists. What each role may do is checked in `taskies_core::testing::sharing`.

use std::sync::Arc;

use axum::Router;
use axum::http::StatusCode;
use rsauth::opaque::generate_setup;
use rsauth::testing::Fakes;
use rsauth::vault::{
    Access, Caller, Identity, Keys, Operation, OsRandom, People, Planned, Trust, new_id,
};
use rsauth::{AuthConfig, EncryptionConfig, RsAuth, Signups};
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use taskies_core::Ports;
use taskies_core::testing::MemoryBlobs;
use taskies_crypto::{Part, Shared, list_group, open_part, parse_shared, seal_part};
use taskies_database::operations::migrate;
use taskies_database::{SqlxBackupRepository, SqlxRecordRepository, SqlxShareRepository};

use crate::helpers::testing::{
    PASSWORD, PUBLIC_URL, SETUP, TestResponse, app, call, config, create_vault, opaque_sign_up,
    opaque_sign_up_named, read_groups, sign_up,
};
use crate::helpers::vaults::AuthVaults;
use crate::routes::sharing::{ListKeyChanges, MAX_LIST_SEEDS};
use crate::{AppDependencies, backup_service, create_app};

const CHANGES: &str = "/api/v1/lists/keys";
const PEOPLE: &str = "/api/v1/lists/home/people";
const MEMBERS: &str = "/api/v1/lists/home/members";
const INVITATIONS: &str = "/api/v1/invitations";

#[test]
fn list_key_changes_bound_the_number_of_lists() {
    let request = |count| {
        json!({
            "keys": { "proof": "test proof" },
            "lists": vec!["home"; count],
        })
    };
    assert!(serde_json::from_value::<ListKeyChanges>(request(MAX_LIST_SEEDS)).is_ok());
    assert!(serde_json::from_value::<ListKeyChanges>(request(MAX_LIST_SEEDS + 1)).is_err());
}

async fn invite(app: &Router, token: &str, account: &str, role: &str) -> TestResponse {
    let person = find(app, token, account).await;
    if person.status != StatusCode::OK {
        return person;
    }
    invite_with_keys(app, token, account, role, &person.body["id"], Value::Null).await
}

async fn find(app: &Router, token: &str, account: &str) -> TestResponse {
    call(
        app,
        "POST",
        PEOPLE,
        Some(token),
        Some(json!({ "account": account })),
    )
    .await
}

async fn invite_with_keys(
    app: &Router,
    token: &str,
    account: &str,
    role: &str,
    id: &Value,
    keys: Value,
) -> TestResponse {
    let body = json!({ "id": id, "account": account, "role": role, "keys": keys });
    call(app, "POST", MEMBERS, Some(token), Some(body)).await
}

async fn get(app: &Router, token: &str, path: &str) -> TestResponse {
    call(app, "GET", path, Some(token), None).await
}

async fn sync(app: &Router, token: &str, push: Value) -> Value {
    let body = json!({ "push": push });
    let answer = call(app, "POST", "/api/v1/sync", Some(token), Some(body)).await;
    assert_eq!(answer.status, StatusCode::OK, "{}", answer.body);
    answer.body
}

struct Group {
    id: String,
    keys: Keys,
}

struct List {
    group: Group,
    owner: Identity,
    member: Identity,
    member_keys: Keys,
    owner_keys: Keys,
    project: Value,
}

fn sealed(group: &Group, kind: &str, id: &str, data: &Value) -> Value {
    let shared =
        seal_part(&group.keys, &mut OsRandom, Part::Shared, kind, id, data).expect("sealed");
    json!(Shared {
        list: "home".to_owned(),
        group: group.id.clone(),
        shared,
        own: None,
    })
}

fn opened(group: &Group, kind: &str, id: &str, data: &Value) -> Value {
    let record = parse_shared(data).expect("shared record");
    assert_eq!(record.list, "home");
    assert_eq!(record.group, group.id);
    open_part(&group.keys, Part::Shared, kind, id, &record.shared).expect("opened")
}

async fn postgres_app(pool: PgPool) -> Router {
    crate::helpers::bootstrap::install_tls();
    let db = PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*pool.connect_options()).clone())
        .await
        .expect("single connection pool");
    migrate::prepare(&db, true)
        .await
        .expect("migrate sharing database");
    let settings = AuthConfig::builder()
        .public_url(PUBLIC_URL)
        .setup_token(SETUP)
        .opaque_setup(generate_setup())
        .encryption(EncryptionConfig::new(Fakes::ENCRYPTION_KEY).expect("valid test key"))
        .registration(Signups::Open)
        .build()
        .expect("valid auth config");
    let auth = RsAuth::builder()
        .pool(db.clone())
        .config(settings)
        .build()
        .await
        .expect("built");
    let config = config();
    let vaults = Arc::new(AuthVaults::new(auth.clone()));
    let records = Arc::new(SqlxRecordRepository::new(db.clone()).with_group_keys(vaults.clone()));
    let blobs = Arc::new(MemoryBlobs::default());
    let backups = Arc::new(backup_service(
        &config,
        Ports {
            records: records.clone(),
            blobs: blobs.clone(),
            files: Arc::new(MemoryBlobs::default()),
            repository: Arc::new(SqlxBackupRepository::new(db.clone())),
            vaults,
        },
    ));
    create_app(AppDependencies {
        config,
        db: db.clone(),
        auth,
        records,
        shares: Arc::new(SqlxShareRepository::new(db)),
        blobs,
        backups,
    })
}

async fn accounts() -> (Router, [String; 3], List) {
    let app = app().await;
    let users = [
        sign_up(&app, "olive").await,
        sign_up(&app, "Mara").await,
        sign_up(&app, "zoe").await,
    ];
    encrypted_list(app, users).await
}

/// An owner with an encrypted list and two other accounts.
async fn encrypted_list(
    app: Router,
    [owner, member, stranger]: [String; 3],
) -> (Router, [String; 3], List) {
    let keys = Keys::generate(&mut OsRandom);
    let olive = create_vault(&app, &owner, &keys).await;
    let member_keys = Keys::generate(&mut OsRandom);
    let mara = create_vault(&app, &member, &member_keys).await;
    let mut trust = Trust::new();
    trust
        .accept(mara.account(), &mara.public(), true)
        .expect("trusted member");
    let caller = Caller {
        identity: &olive,
        keys: &keys,
        access: Access::EndToEnd,
    };
    let (ring, revision) = read_groups(&app, &owner, caller, &mut trust).await;
    let id = list_group(olive.account(), "home");
    let operations = [Operation::Create {
        group: id.clone(),
        parent: None,
    }];
    let people = People::default();
    let planned = ring
        .plan(
            &mut OsRandom,
            caller,
            (&trust, revision),
            &operations,
            &people,
        )
        .expect("plan to share the group");
    let Planned::Ready(plan) = planned else {
        panic!("expected a group change");
    };
    let direct = call(
        &app,
        "POST",
        "/api/auth/sharing/changes",
        Some(&owner),
        Some(json!(plan.request())),
    )
    .await;
    assert_eq!(direct.status, StatusCode::NOT_FOUND, "{}", direct.body);
    let mismatched = call(
        &app,
        "POST",
        CHANGES,
        Some(&owner),
        Some(json!({ "keys": plan.request(), "lists": ["another-list"] })),
    )
    .await;
    assert_eq!(
        mismatched.status,
        StatusCode::BAD_REQUEST,
        "{}",
        mismatched.body
    );
    assert_eq!(mismatched.body["field"], "lists");
    let created = call(
        &app,
        "POST",
        CHANGES,
        Some(&owner),
        Some(json!({ "keys": plan.request(), "lists": ["home"] })),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.body);
    let group = Group {
        keys: plan.group(&id).expect("planned group").keys().clone(),
        id,
    };

    let data = json!({ "id": "home", "name": "Home", "createdAt": 1, "updatedAt": 1 });
    let project = sealed(&group, "projects", "home", &data);
    let mut owner_project = project.clone();
    owner_project["own"] = json!(
        seal_part(
            &keys,
            &mut OsRandom,
            Part::Own,
            "projects",
            "home",
            &json!({ "group": group.id }),
        )
        .expect("seal owner proof")
    );
    let home = json!([{
        "kind": "projects", "id": "home", "updatedAt": 1, "data": owner_project,
    }]);
    let saved = sync(&app, &owner, home).await;
    assert_eq!(saved["accepted"][0]["id"], "home", "{saved}");
    let list = List {
        group,
        owner: olive,
        member: mara,
        member_keys,
        owner_keys: keys,
        project,
    };
    (app, [owner, member, stranger], list)
}

async fn open_group(app: &Router, member: &str, list: &List) -> Group {
    let id = &list.group.id;
    let mut trust = Trust::new();
    trust
        .accept(list.owner.account(), &list.owner.public(), true)
        .expect("trusted owner");
    let caller = Caller {
        identity: &list.member,
        keys: &list.member_keys,
        access: Access::EndToEnd,
    };
    let (ring, _) = read_groups(app, member, caller, &mut trust).await;
    let group = ring.group(id).expect("opened group");
    Group {
        id: id.clone(),
        keys: group.keys().clone(),
    }
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn a_list_is_shared_from_invitation_to_leaving(pool: PgPool) {
    let app = postgres_app(pool).await;
    let users = [
        opaque_sign_up_named(&app, "olive", "Ann Lee", PASSWORD).await,
        opaque_sign_up_named(&app, "mara", "Ann Lee", PASSWORD).await,
        opaque_sign_up(&app, "zoe", PASSWORD).await,
    ];
    let (app, [owner, member, stranger], list) = encrypted_list(app, users).await;
    let group = &list.group.id;
    let inventory = format!("/api/v1/list-inventories/{group}");
    let owned = get(&app, &owner, &inventory).await;
    assert_eq!(owned.status, StatusCode::OK, "{}", owned.body);
    let initial = &owned.body["data"];
    assert_eq!(initial["group"], *group);
    assert_eq!(initial["list"], "home");
    assert_eq!(initial["records"].as_array().expect("inventory").len(), 1);
    assert_eq!(initial["records"][0]["data"], list.project);
    assert!(
        initial["feed"]
            .as_str()
            .expect("feed")
            .starts_with("taskies-list-v1:")
    );
    assert_eq!(
        get(&app, &stranger, &inventory).await.status,
        StatusCode::NOT_FOUND
    );
    let invited = invite(&app, &owner, " mara ", "editor").await;
    assert_eq!(invited.status, StatusCode::CREATED, "{}", invited.body);
    let mara = invited.body["member"]["id"].clone();
    assert_eq!(
        get(&app, &member, &inventory).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        invited.body["member"]["name"], "mara",
        "what the owner typed"
    );

    let members = get(&app, &owner, MEMBERS).await.body;
    assert_eq!(members["total"], 2);
    assert_eq!(members["items"][0]["name"], "Ann Lee");
    assert_eq!(members["items"][0]["you"], true);
    assert_eq!(members["items"][0]["username"], "olive");
    let olive = &members["items"][0]["id"];
    let open = &members["items"][1];
    assert_eq!(open["name"], "mara", "what the owner typed");
    assert_eq!(open["joined"], false);

    let invitations = get(&app, &member, INVITATIONS).await.body;
    let invitation = &invitations["items"][0];
    let id = invitation["id"].as_str().expect("id").to_owned();
    assert_eq!(
        *invitation,
        json!({
            "id": id, "list": "home", "project": list.project, "owner": olive, "ownerName": "Ann Lee", "ownerUsername": "olive",
            "role": "editor",
        })
    );
    let accept = format!("{INVITATIONS}/{id}/accept");
    let pending = call(&app, "POST", &accept, Some(&member), None).await;
    assert_eq!(pending.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(pending.body["code"], "KEY_NOT_ACCEPTED");
    // Withdraw the keyless invitation, then save the group change with the new invitation.
    let remove = format!("{MEMBERS}/{}/remove", mara.as_str().expect("member id"));
    let withdrawn = call(&app, "POST", &remove, Some(&owner), Some(json!({}))).await;
    assert_eq!(withdrawn.status, StatusCode::OK, "{}", withdrawn.body);
    let caller = Caller {
        identity: &list.owner,
        keys: &list.owner_keys,
        access: Access::EndToEnd,
    };
    let mut trust = Trust::new();
    trust
        .accept(list.member.account(), &list.member.public(), true)
        .expect("trusted member");
    let (ring, revision) = read_groups(&app, &owner, caller, &mut trust).await;
    let operations = [Operation::Share {
        group: group.clone(),
        people: vec![list.member.account().to_owned()],
        inside: vec![],
    }];
    let people = People::from([(list.member.account().to_owned(), Some(list.member.public()))]);
    let Planned::Ready(plan) = ring
        .plan(
            &mut OsRandom,
            caller,
            (&trust, revision),
            &operations,
            &people,
        )
        .expect("plan invitation")
    else {
        panic!("expected invitation plan");
    };
    let keys = json!(plan.request());
    let invited = invite_with_keys(&app, &owner, "mara", "editor", &mara, keys.clone()).await;
    assert_eq!(invited.status, StatusCode::CREATED, "{}", invited.body);
    assert!(invited.body["keys"]["position"].is_i64());

    let invitations = get(&app, &member, INVITATIONS).await.body;
    let invitation = &invitations["items"][0];
    let id = invitation["id"].as_str().expect("id");
    let accept = format!("{INVITATIONS}/{id}/accept");
    let accepted = call(&app, "POST", &accept, Some(&member), None).await;
    assert_eq!(accepted.status, StatusCode::NO_CONTENT, "{}", accepted.body);
    let joined = open_group(&app, &member, &list).await;
    let members = get(&app, &member, MEMBERS).await.body;
    assert_eq!(members["items"][0]["name"], "Ann Lee");
    assert_eq!(members["items"][0]["username"], "olive");
    assert_eq!(members["items"][1]["name"], "Ann Lee");
    assert_eq!(members["items"][1]["username"], "mara");
    let project = opened(&joined, "projects", "home", &invitation["project"]);
    assert_eq!(project["name"], "Home");

    // A task the member adds reaches the owner.
    let task = json!({ "id": "milk", "projectId": "home", "title": "Milk", "createdAt": 2, "updatedAt": 2 });
    let milk = json!([{
        "kind": "tasks", "id": "milk", "updatedAt": 2,
        "data": sealed(&joined, "tasks", "milk", &task),
    }]);
    let synced = sync(&app, &member, milk).await;
    assert_eq!(synced["accepted"][0]["id"], "milk", "{synced}");
    assert_eq!(
        synced["shares"],
        json!([{ "id": "home", "group": group, "owner": olive, "ownerName": "Ann Lee", "ownerUsername": "olive", "role": "editor" }])
    );
    let synced = sync(&app, &owner, json!([])).await;
    assert_eq!(
        synced["shares"],
        json!([{ "id": "home", "group": group, "owner": olive, "people": [mara], "role": "owner" }])
    );
    let milk = synced["pull"]
        .as_array()
        .expect("pull")
        .iter()
        .find(|row| row["id"] == "milk")
        .expect("member task");
    assert_eq!(opened(&list.group, "tasks", "milk", &milk["data"]), task);
    let reading = get(&app, &member, &inventory).await;
    assert_eq!(reading.status, StatusCode::OK, "{}", reading.body);
    let snapshot = &reading.body["data"];
    assert_eq!(snapshot["feed"], initial["feed"]);
    assert!(
        snapshot["boundary"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap()
            > initial["boundary"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap()
    );
    let records = snapshot["records"].as_array().expect("complete inventory");
    assert_eq!(records.len(), 2);
    let saved = records
        .iter()
        .find(|row| row["id"] == "milk")
        .expect("task");
    assert_eq!(saved["version"], milk["seq"].to_string());
    assert_eq!(saved["data"], milk["data"]);

    // The member sees who is in the list, and leaves it.
    let members = get(&app, &member, MEMBERS).await.body;
    assert_eq!(members["items"][1]["name"], "Ann Lee");
    let you = format!(
        "{MEMBERS}/{}",
        members["items"][1]["id"].as_str().expect("id")
    );
    let role = json!({ "role": "viewer" });
    let own = call(&app, "PATCH", &you, Some(&member), Some(role.clone())).await;
    assert_eq!(own.status, StatusCode::FORBIDDEN);
    let changed = call(&app, "PATCH", &you, Some(&owner), Some(role)).await;
    assert_eq!(changed.status, StatusCode::NO_CONTENT);
    let left = call(
        &app,
        "POST",
        &format!("{you}/remove"),
        Some(&member),
        Some(json!({})),
    )
    .await;
    assert_eq!(left.status, StatusCode::OK);
    assert_eq!(
        get(&app, &member, MEMBERS).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(sync(&app, &member, json!([])).await["shares"], json!([]));
    assert_eq!(
        get(&app, &member, &inventory).await.status,
        StatusCode::NOT_FOUND
    );

    // A stale group request cannot recreate the membership.
    let conflict = invite_with_keys(&app, &owner, "mara", "editor", &mara, keys).await;
    assert_eq!(conflict.status, StatusCode::CONFLICT, "{}", conflict.body);
    assert_eq!(conflict.body["code"], "SHARING_CONFLICT");
    assert_eq!(get(&app, &member, INVITATIONS).await.body["total"], 0);

    // A keyless departure leaves the group usable until the owner sends a key change.
    let invited = invite(&app, &owner, "mara", "editor").await;
    assert_eq!(invited.status, StatusCode::CREATED);
    let (ring, revision) = read_groups(&app, &owner, caller, &mut trust).await;
    let current = ring.group(group).expect("current group");
    let previous_kid = *current.keys().kid();
    assert_eq!(current.members().len(), 2);
    let operations = [Operation::Remove {
        group: group.clone(),
        people: vec![list.member.account().to_owned()],
    }];
    let Planned::Ready(plan) = ring
        .plan(
            &mut OsRandom,
            caller,
            (&trust, revision),
            &operations,
            &People::default(),
        )
        .expect("plan removal")
    else {
        panic!("expected removal plan");
    };
    let before = get(&app, &owner, &inventory).await.body;
    let _stranger_key = create_vault(&app, &stranger, &Keys::generate(&mut OsRandom)).await;
    for (path, body) in [
        (CHANGES, json!({ "keys": plan.request(), "lists": [] })),
        (
            "/api/v1/lists/cleanup-keys",
            json!({ "keys": plan.request(), "absent": [{ "group": group, "people": [mara] }] }),
        ),
    ] {
        let foreign = call(&app, "POST", path, Some(&stranger), Some(body)).await;
        assert!(foreign.status.is_client_error(), "{path}: {}", foreign.body);
    }
    assert_eq!(get(&app, &owner, &inventory).await.body, before);
    let (unchanged, _) = read_groups(&app, &owner, caller, &mut trust).await;
    let unchanged = unchanged.group(group).expect("unchanged group");
    assert_eq!(unchanged.keys().kid(), &previous_kid);
    assert_eq!(unchanged.members().len(), 2);

    let removed = call(
        &app,
        "POST",
        &remove,
        Some(&owner),
        Some(json!({ "keys": plan.request() })),
    )
    .await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.body);
    assert!(removed.body["keys"]["position"].is_i64());
    assert_eq!(get(&app, &member, INVITATIONS).await.body["total"], 0);

    let (ring, _) = read_groups(&app, &owner, caller, &mut trust).await;
    let current = ring.group(group).expect("rotated group");
    assert_eq!(current.members().len(), 1);
    assert_ne!(current.keys().kid(), &previous_kid);

    let rotated = Group {
        id: group.clone(),
        keys: current.keys().clone(),
    };
    let absent = Group {
        id: new_id(&mut OsRandom),
        keys: current.keys().clone(),
    };
    let push = [("stale", &joined), ("absent", &absent), ("fresh", &rotated)].map(|(id, group)| {
        let data = json!({
            "id": id, "projectId": "home", "title": id, "createdAt": 3, "updatedAt": 3
        });
        json!({
            "kind": "tasks", "id": id, "updatedAt": 3,
            "data": sealed(group, "tasks", id, &data),
        })
    });
    let synced = sync(&app, &owner, json!(push)).await;
    assert_eq!(synced["accepted"][0]["id"], "fresh", "{synced}");
    let rejected = synced["rejected"].as_array().expect("rejected records");
    assert_eq!(rejected.len(), 2);
    for id in ["stale", "absent"] {
        assert!(
            rejected.iter().any(|record| {
                record["id"] == id && record["code"] == "ENCRYPTION_KEY_REPLACED"
            }),
            "{synced}"
        );
    }

    let large = (0..8)
        .map(|index| {
            let id = format!("large-{index}");
            let record = json!({
                "id": id, "projectId": "home", "title": "Large note",
                "notes": "x".repeat(100_000), "createdAt": 4, "updatedAt": 4,
            });
            json!({
                "kind": "tasks", "id": id, "updatedAt": 4,
                "data": sealed(&rotated, "tasks", &id, &record),
            })
        })
        .collect::<Vec<_>>();
    let saved = sync(&app, &owner, json!(large)).await;
    assert_eq!(
        saved["accepted"].as_array().expect("large records").len(),
        8
    );
    let refused = get(&app, &owner, &inventory).await;
    assert_eq!(
        refused.status,
        StatusCode::PAYLOAD_TOO_LARGE,
        "{}",
        refused.body
    );
    assert_eq!(refused.body["code"], "LIST_INVENTORY_TOO_LARGE");
    assert!(refused.body.get("data").is_none());
}

#[tokio::test]
async fn an_owner_cannot_try_out_many_accounts() {
    let (app, [owner, ..], _) = accounts().await;
    for _ in 0..20 {
        let missing = invite(&app, &owner, "nobody", "editor").await;
        assert_eq!(missing.status, StatusCode::UNPROCESSABLE_ENTITY);
    }
    let refused = find(&app, &owner, "mara").await;
    assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(refused.body["code"], "INVITE_RATE_LIMITED");
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn one_account_cannot_fill_the_invitations_of_another(pool: PgPool) {
    let app = postgres_app(pool.clone()).await;
    let users = [
        opaque_sign_up(&app, "olive", PASSWORD).await,
        opaque_sign_up(&app, "mara", PASSWORD).await,
        opaque_sign_up(&app, "zoe", PASSWORD).await,
    ];
    let (app, [owner, member, _], _) = encrypted_list(app, users).await;
    let invited = invite(&app, &owner, "mara", "editor").await;
    assert_eq!(invited.status, StatusCode::CREATED, "{}", invited.body);
    let first = get(&app, &member, INVITATIONS).await.body;
    assert_eq!(first["items"].as_array().expect("items").len(), 1);
    let next = get(&app, &member, &format!("{INVITATIONS}?offset=1")).await;
    assert_eq!(next.body, json!({ "items": [], "total": 1 }));
    let invalid = get(&app, &member, &format!("{INVITATIONS}?offset=-1")).await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid.body["code"], "VALIDATION_ERROR");
    let declined = call(&app, "DELETE", INVITATIONS, Some(&member), None).await;
    assert_eq!(declined.status, StatusCode::NO_CONTENT, "{}", declined.body);

    sqlx::query(
        "INSERT INTO list_members (owner_id, user_id, list_id, role, invited_as)
         SELECT owner.id, member.id, 'list-' || number, 'viewer', 'mara'
         FROM auth.users owner, auth.users member, generate_series(1, 100) AS number
         WHERE owner.username = 'olive' AND member.username = 'mara'",
    )
    .execute(&pool)
    .await
    .expect("open invitations");
    let refused = invite(&app, &owner, "mara", "editor").await;
    assert_eq!(
        refused.status,
        StatusCode::TOO_MANY_REQUESTS,
        "{}",
        refused.body
    );
    assert_eq!(refused.body["code"], "TOO_MANY_INVITATIONS");
    assert_eq!(get(&app, &member, INVITATIONS).await.body["total"], 100);
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn declining_all_closes_the_list_and_key_invitations(pool: PgPool) {
    let app = postgres_app(pool).await;
    let users = [
        opaque_sign_up(&app, "olive", PASSWORD).await,
        opaque_sign_up(&app, "mara", PASSWORD).await,
        opaque_sign_up(&app, "zoe", PASSWORD).await,
    ];
    let (app, [owner, member, _], list) = encrypted_list(app, users).await;
    let caller = Caller {
        identity: &list.owner,
        keys: &list.owner_keys,
        access: Access::EndToEnd,
    };
    let mut trust = Trust::new();
    trust
        .accept(list.member.account(), &list.member.public(), true)
        .expect("trusted member");
    let (ring, revision) = read_groups(&app, &owner, caller, &mut trust).await;
    let Planned::Ready(plan) = ring
        .plan(
            &mut OsRandom,
            caller,
            (&trust, revision),
            &[Operation::Share {
                group: list.group.id.clone(),
                people: vec![list.member.account().to_owned()],
                inside: vec![],
            }],
            &People::from([(list.member.account().to_owned(), Some(list.member.public()))]),
        )
        .expect("key invitation")
    else {
        panic!("expected invitation plan");
    };
    let invited = invite_with_keys(
        &app,
        &owner,
        "mara",
        "editor",
        &json!(list.member.account()),
        json!(plan.request()),
    )
    .await;
    assert_eq!(invited.status, StatusCode::CREATED, "{}", invited.body);
    let group = format!("/api/auth/sharing/groups/{}", list.group.id);
    assert_eq!(
        get(&app, &member, group.as_str()).await.status,
        StatusCode::OK
    );
    let direct = call(
        &app,
        "DELETE",
        "/api/auth/sharing/invitations",
        Some(&member),
        None,
    )
    .await;
    assert_eq!(direct.status, StatusCode::NOT_FOUND);
    assert_eq!(get(&app, &member, INVITATIONS).await.body["total"], 1);
    let declined = call(&app, "DELETE", INVITATIONS, Some(&member), None).await;
    assert_eq!(declined.status, StatusCode::NO_CONTENT, "{}", declined.body);
    assert_eq!(get(&app, &member, INVITATIONS).await.body["total"], 0);
    assert_eq!(
        get(&app, &member, group.as_str()).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(get(&app, &owner, MEMBERS).await.body["total"], 1);
}

#[tokio::test]
async fn invitations_are_refused_with_a_reason() {
    let (app, [owner, member, stranger], _) = accounts().await;
    let missing = invite(&app, &owner, "nobody", "editor").await;
    assert_eq!(missing.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(missing.body["code"], "ACCOUNT_NOT_FOUND");
    for (account, role) in [("mara", "owner"), ("mara", "admin"), ("olive", "editor")] {
        let refused = invite(&app, &owner, account, role).await;
        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{account} {role}");
    }

    // Someone else's list does not exist, whether or not the account does.
    for account in ["olive", "nobody"] {
        let foreign = invite(&app, &stranger, account, "editor").await;
        assert_eq!(foreign.status, StatusCode::NOT_FOUND);
    }
    invite(&app, &owner, "mara", "viewer").await;
    let id = get(&app, &member, INVITATIONS).await.body["items"][0]["id"].clone();
    let path = format!("{INVITATIONS}/{}", id.as_str().expect("id"));
    for (method, path) in [("DELETE", path.clone()), ("POST", format!("{path}/accept"))] {
        let foreign = call(&app, method, &path, Some(&stranger), None).await;
        assert_eq!(foreign.status, StatusCode::NOT_FOUND);
        let anonymous = call(&app, method, &path, None, None).await;
        assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);
    }
    let declined = call(&app, "DELETE", &path, Some(&member), None).await;
    assert_eq!(declined.status, StatusCode::NO_CONTENT);
    assert_eq!(get(&app, &owner, MEMBERS).await.body["total"], 1);
}
