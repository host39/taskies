//! The routes of shared lists. What each role may do is checked in `taskies_core::testing::sharing`.

use axum::Router;
use axum::http::StatusCode;
use serde_json::{Value, json};

use crate::helpers::testing::{TestResponse, app, call, sign_up};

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

/// An owner with the list `home`, and two more accounts.
async fn accounts() -> (Router, [String; 3]) {
    let app = app().await;
    let mut tokens = Vec::new();
    for name in ["olive", "Mara", "zoe"] {
        tokens.push(sign_up(&app, name).await);
    }
    let home = json!([{
        "kind": "projects", "id": "home", "updatedAt": 1,
        "data": { "id": "home", "name": "Home", "createdAt": 1, "updatedAt": 1 },
    }]);
    sync(&app, &tokens[0], home).await;
    (app, tokens.try_into().expect("three"))
}

#[tokio::test]
async fn a_list_is_shared_from_invitation_to_leaving() {
    let (app, [owner, member, _]) = accounts().await;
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
            "id": id, "list": "home", "name": "Home", "owner": olive, "ownerName": "olive",
            "role": "editor",
        })
    );
    let accept = format!("{INVITATIONS}/{id}/accept");
    let accepted = call(&app, "POST", &accept, Some(&member), None).await;
    assert_eq!(accepted.status, StatusCode::NO_CONTENT);

    // A task the member adds reaches the owner.
    let milk = json!([{
        "kind": "tasks", "id": "milk", "updatedAt": 2,
        "data": { "id": "milk", "projectId": "home", "title": "Milk", "createdAt": 2, "updatedAt": 2 },
    }]);
    let synced = sync(&app, &member, milk).await;
    assert_eq!(
        synced["shares"],
        json!([{ "id": "home", "owner": olive, "ownerName": "olive", "role": "editor" }])
    );
    let synced = sync(&app, &owner, json!([])).await;
    assert_eq!(
        synced["shares"],
        json!([{ "id": "home", "owner": olive, "people": [mara], "role": "owner" }])
    );
    assert!(synced["pull"].to_string().contains("Milk"));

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
    let (app, [owner, ..]) = accounts().await;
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
    let (app, [owner, member, stranger]) = accounts().await;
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
