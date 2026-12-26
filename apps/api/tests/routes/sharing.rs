//! The routes of shared lists. What each role may do is checked in `taskies_core::testing::sharing`.

use axum::Router;
use axum::http::StatusCode;
use rsauth::vault::{Access, Caller, Group, Identity, Keys, OsRandom, Seat, Trust, new_id};
use serde_json::{Value, json};
use taskies_crypto::{Part, Shared, open_part, parse_shared, seal_part};

use crate::helpers::testing::{TestResponse, app, call, create_vault, sign_up};

const GROUPS: &str = "/api/auth/sharing/groups";
const MEMBERS: &str = "/api/v1/lists/home/members";
const INVITATIONS: &str = "/api/v1/invitations";

async fn invite(app: &Router, token: &str, account: &str, role: &str) -> TestResponse {
    let body = json!({ "account": account, "role": role });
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

struct List {
    group: Group,
    owner: Identity,
    member: Identity,
    project: Value,
}

fn sealed(group: &Group, kind: &str, id: &str, data: &Value) -> Value {
    let shared =
        seal_part(group.keys(), &mut OsRandom, Part::Shared, kind, id, data).expect("sealed");
    json!(Shared {
        list: "home".to_owned(),
        group: group.header().group.clone(),
        shared,
        own: None,
    })
}

fn opened(group: &Group, kind: &str, id: &str, data: &Value) -> Value {
    let record = parse_shared(data).expect("shared record");
    assert_eq!(record.list, "home");
    assert_eq!(record.group, group.header().group);
    open_part(group.keys(), Part::Shared, kind, id, &record.shared).expect("opened")
}

/// An owner with an encrypted list, one group invitation and an unrelated account.
async fn accounts() -> (Router, [String; 3], List) {
    let app = app().await;
    let owner = sign_up(&app, "olive").await;
    let member = sign_up(&app, "Mara").await;
    let stranger = sign_up(&app, "zoe").await;
    let keys = Keys::generate(&mut OsRandom);
    let olive = create_vault(&app, &owner, &keys).await;
    let mara = create_vault(&app, &member, &Keys::generate(&mut OsRandom)).await;
    let mut trust = Trust::new();
    trust
        .accept(mara.account(), &mara.public(), true)
        .expect("trusted member");
    let seat = |identity: &Identity, manager| Seat {
        account: identity.account().to_owned(),
        key: identity.public(),
        manager,
    };
    let caller = Caller {
        identity: &olive,
        keys: &keys,
        access: Access::OnlyMyDevices,
    };
    let id = new_id(&mut OsRandom);
    let seats = [seat(&olive, true), seat(&mara, false)];
    let (group, change) =
        Group::create(&mut OsRandom, caller, &mut trust, &id, &seats).expect("group");
    let created = call(&app, "POST", GROUPS, Some(&owner), Some(json!(change))).await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);

    let data = json!({ "id": "home", "name": "Home", "createdAt": 1, "updatedAt": 1 });
    let project = sealed(&group, "projects", "home", &data);
    let home = json!([{
        "kind": "projects", "id": "home", "updatedAt": 1, "data": project,
    }]);
    let saved = sync(&app, &owner, home).await;
    assert_eq!(saved["accepted"][0]["id"], "home", "{saved}");
    let list = List {
        group,
        owner: olive,
        member: mara,
        project,
    };
    (app, [owner, member, stranger], list)
}

async fn accept_group(app: &Router, member: &str, list: &List) -> Group {
    let id = &list.group.header().group;
    let path = format!("{GROUPS}/{id}");
    let accepted = call(app, "POST", &format!("{path}/accept"), Some(member), None).await;
    assert_eq!(accepted.status, StatusCode::NO_CONTENT, "{}", accepted.body);
    let fetched = get(app, member, &path).await;
    assert_eq!(fetched.status, StatusCode::OK, "{}", fetched.body);
    let state = serde_json::from_value(fetched.body["data"].clone()).expect("group state");
    let mut trust = Trust::new();
    trust
        .accept(list.owner.account(), &list.owner.public(), true)
        .expect("trusted owner");
    list.member
        .open_group(&mut trust, id, &state, Access::OnlyMyDevices)
        .expect("opened group")
}

#[tokio::test]
async fn a_list_is_shared_from_invitation_to_leaving() {
    let (app, [owner, member, _], list) = accounts().await;
    let group = &list.group.header().group;
    let invited = invite(&app, &owner, " mara ", "editor").await;
    assert_eq!(invited.status, StatusCode::CREATED, "{}", invited.body);
    let mara = invited.body["id"].clone();
    assert_eq!(invited.body["name"], "mara", "what the owner typed");

    let members = get(&app, &owner, MEMBERS).await.body;
    assert_eq!(members["total"], 2);
    assert_eq!(members["items"][0]["name"], "olive");
    assert_eq!(members["items"][0]["you"], true);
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
            "id": id, "list": "home", "project": list.project, "owner": olive, "ownerName": "olive",
            "role": "editor",
        })
    );
    let accept = format!("{INVITATIONS}/{id}/accept");
    let pending = call(&app, "POST", &accept, Some(&member), None).await;
    assert_eq!(pending.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(pending.body["code"], "KEY_NOT_ACCEPTED");
    let joined = accept_group(&app, &member, &list).await;
    let project = opened(&joined, "projects", "home", &invitation["project"]);
    assert_eq!(project["name"], "Home");
    let accepted = call(&app, "POST", &accept, Some(&member), None).await;
    assert_eq!(accepted.status, StatusCode::NO_CONTENT);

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
        json!([{ "id": "home", "group": group, "owner": olive, "ownerName": "olive", "role": "editor" }])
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

    // The member sees who is in the list, and leaves it.
    let members = get(&app, &member, MEMBERS).await.body;
    assert_eq!(members["items"][1]["name"], "Mara");
    let you = format!(
        "{MEMBERS}/{}",
        members["items"][1]["id"].as_str().expect("id")
    );
    let role = json!({ "role": "viewer" });
    let own = call(&app, "PATCH", &you, Some(&member), Some(role.clone())).await;
    assert_eq!(own.status, StatusCode::FORBIDDEN);
    let changed = call(&app, "PATCH", &you, Some(&owner), Some(role)).await;
    assert_eq!(changed.status, StatusCode::NO_CONTENT);
    let left = call(&app, "DELETE", &you, Some(&member), None).await;
    assert_eq!(left.status, StatusCode::NO_CONTENT);
    assert_eq!(
        get(&app, &member, MEMBERS).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(sync(&app, &member, json!([])).await["shares"], json!([]));
}

#[tokio::test]
async fn an_owner_cannot_try_out_many_accounts() {
    let (app, [owner, ..], _) = accounts().await;
    for _ in 0..20 {
        let missing = invite(&app, &owner, "nobody", "editor").await;
        assert_eq!(missing.status, StatusCode::UNPROCESSABLE_ENTITY);
    }
    let refused = invite(&app, &owner, "mara", "editor").await;
    assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(refused.body["code"], "INVITE_RATE_LIMITED");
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
