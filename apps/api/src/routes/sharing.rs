//! Who is in a shared list (`docs/sync.md`, "Shared Lists"), mounted under `/api` behind rsauth's
//! guard. The records of a shared list travel with sync; these routes only change its people.

use std::collections::HashMap;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use rsauth::UserId;
use serde_json::Value;
use taskies_contracts::{
    ErrorResponse, InviteMemberRequest, ListInvitation, ListMember, ListResponse, MemberRoleRequest,
};
use taskies_core::{DomainError, NewMember, Role, encrypted};
use taskies_middleware::{Caller, HttpError, JsonBody, PathParams};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use crate::config::AppState;

/// Shown for an account that was deleted while the request ran.
const UNKNOWN: &str = "Unknown";

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(members, invite))
        .routes(routes!(set_role, remove))
        .routes(routes!(invitations))
        .routes(routes!(accept))
        .routes(routes!(decline))
}

/// Everyone in a list. Only its owner sees open invitations.
#[utoipa::path(
    get,
    path = "/v1/lists/{listId}/members",
    tag = "sharing",
    operation_id = "listMembers",
    security(("bearerAuth" = [])),
    params(("listId" = String, Path, description = "The project id of the list")),
    responses(
        (status = OK, description = "The owner first, then the others", body = ListResponse<ListMember>),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such list, or the caller is not in it", body = ErrorResponse),
    )
)]
async fn members(
    State(state): State<AppState>,
    caller: Caller,
    PathParams(list): PathParams<String>,
) -> Result<Json<ListResponse<ListMember>>, HttpError> {
    let members = state.sharing.members(caller.user_id, &list).await?;
    let mut names = names(&state, members.iter().map(|member| member.user)).await?;
    let items = members
        .into_iter()
        .map(|member| ListMember {
            id: member.user.to_string(),
            role: member.role.to_string(),
            joined: member.invited_as.is_none(),
            you: member.user == caller.user_id,
            name: member.invited_as.unwrap_or_else(|| {
                names
                    .remove(&member.user)
                    .unwrap_or_else(|| UNKNOWN.to_owned())
            }),
        })
        .collect();
    Ok(Json(response(items)))
}

/// Invites an account to a list of the caller's. It gets access once it accepts.
#[utoipa::path(
    post,
    path = "/v1/lists/{listId}/members",
    tag = "sharing",
    operation_id = "inviteMember",
    security(("bearerAuth" = [])),
    params(("listId" = String, Path, description = "The project id of the list")),
    request_body = InviteMemberRequest,
    responses(
        (status = CREATED, description = "Invited", body = ListMember),
        (status = BAD_REQUEST, description = "Unknown role, or the caller's own account (`VALIDATION_ERROR`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = FORBIDDEN, description = "The caller is not the owner", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such list", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "`ACCOUNT_NOT_FOUND`, `ALREADY_MEMBER`, `TOO_MANY_MEMBERS`, `INBOX_NOT_SHARED`, `LIST_NOT_ENCRYPTED`, `MEMBER_NOT_ENCRYPTED` or `MEMBER_ENCRYPTED`", body = ErrorResponse),
        (status = TOO_MANY_REQUESTS, description = "Too many invitations in a short time (`INVITE_RATE_LIMITED`)", body = ErrorResponse),
    )
)]
async fn invite(
    State(state): State<AppState>,
    caller: Caller,
    PathParams(list): PathParams<String>,
    JsonBody(body): JsonBody<InviteMemberRequest>,
) -> Result<(StatusCode, Json<ListMember>), HttpError> {
    let role = role(&body.role)?;
    // Before the lookup, so only the owner of a list learns whether an account exists.
    state.sharing.check_invite(caller.user_id, &list).await?;
    let handle = body.account.trim();
    let account = state
        .auth
        .service()
        .find_user(handle)
        .await?
        .ok_or_else(|| {
            DomainError::business_rule(
                "No account here has this username or email address.",
                "ACCOUNT_NOT_FOUND",
            )
        })?;
    let member = NewMember {
        user: account.id.as_uuid(),
        role,
        invited_as: handle.to_owned(),
    };
    state.sharing.invite(caller.user_id, &list, member).await?;
    tracing::info!(user_id = %caller.user_id, member_id = %account.id, "api.sharing.invited");
    let invited = ListMember {
        id: account.id.to_string(),
        name: handle.to_owned(),
        role: role.to_string(),
        joined: false,
        you: false,
    };
    Ok((StatusCode::CREATED, Json(invited)))
}

/// Changes what a member of the caller's list may do.
#[utoipa::path(
    patch,
    path = "/v1/lists/{listId}/members/{accountId}",
    tag = "sharing",
    operation_id = "updateMember",
    security(("bearerAuth" = [])),
    params(
        ("listId" = String, Path, description = "The project id of the list"),
        ("accountId" = Uuid, Path),
    ),
    request_body = MemberRoleRequest,
    responses(
        (status = NO_CONTENT, description = "Changed"),
        (status = BAD_REQUEST, description = "Unknown role (`VALIDATION_ERROR`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = FORBIDDEN, description = "The caller is not the owner", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such list or member", body = ErrorResponse),
    )
)]
async fn set_role(
    State(state): State<AppState>,
    caller: Caller,
    PathParams((list, account)): PathParams<(String, Uuid)>,
    JsonBody(body): JsonBody<MemberRoleRequest>,
) -> Result<StatusCode, HttpError> {
    let role = role(&body.role)?;
    state
        .sharing
        .set_role(caller.user_id, &list, account, role)
        .await?;
    tracing::info!(user_id = %caller.user_id, member_id = %account, role = %role, "api.sharing.role-changed");
    Ok(StatusCode::NO_CONTENT)
}

/// Removes someone from the caller's list, or takes the caller out of someone else's.
#[utoipa::path(
    delete,
    path = "/v1/lists/{listId}/members/{accountId}",
    tag = "sharing",
    operation_id = "removeMember",
    security(("bearerAuth" = [])),
    params(
        ("listId" = String, Path, description = "The project id of the list"),
        ("accountId" = Uuid, Path),
    ),
    responses(
        (status = NO_CONTENT, description = "Removed"),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = FORBIDDEN, description = "A member may only remove themselves", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such list or member", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "The owner cannot leave (`OWNER_STAYS`)", body = ErrorResponse),
    )
)]
async fn remove(
    State(state): State<AppState>,
    caller: Caller,
    PathParams((list, account)): PathParams<(String, Uuid)>,
) -> Result<StatusCode, HttpError> {
    state.sharing.remove(caller.user_id, &list, account).await?;
    tracing::info!(user_id = %caller.user_id, member_id = %account, "api.sharing.removed");
    Ok(StatusCode::NO_CONTENT)
}

/// The caller's open invitations.
#[utoipa::path(
    get,
    path = "/v1/invitations",
    tag = "sharing",
    operation_id = "listInvitations",
    security(("bearerAuth" = [])),
    responses(
        (status = OK, description = "Oldest first", body = ListResponse<ListInvitation>),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
    )
)]
async fn invitations(
    State(state): State<AppState>,
    caller: Caller,
) -> Result<Json<ListResponse<ListInvitation>>, HttpError> {
    let open = state.sharing.invitations(caller.user_id).await?;
    let names = names(&state, open.iter().map(|invitation| invitation.owner)).await?;
    let items = open
        .into_iter()
        .map(|invitation| {
            let sealed = encrypted(&invitation.project);
            let name = invitation.project.get("name").and_then(Value::as_str);
            ListInvitation {
                id: invitation.id.to_string(),
                list: invitation.list,
                name: name.filter(|_| !sealed).map(str::to_owned),
                owner: invitation.owner.to_string(),
                owner_name: names
                    .get(&invitation.owner)
                    .map_or(UNKNOWN, String::as_str)
                    .to_owned(),
                role: invitation.role.to_string(),
                project: sealed.then_some(invitation.project),
            }
        })
        .collect();
    Ok(Json(response(items)))
}

/// Joins a list. Its records come with the next sync.
#[utoipa::path(
    post,
    path = "/v1/invitations/{id}/accept",
    tag = "sharing",
    operation_id = "acceptInvitation",
    security(("bearerAuth" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = NO_CONTENT, description = "Joined"),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such open invitation", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "`ENCRYPTION_ON`, `KEY_NOT_ACCEPTED` or `LIST_EXISTS`", body = ErrorResponse),
    )
)]
async fn accept(
    State(state): State<AppState>,
    caller: Caller,
    PathParams(id): PathParams<Uuid>,
) -> Result<StatusCode, HttpError> {
    state.sharing.accept(caller.user_id, id).await?;
    tracing::info!(user_id = %caller.user_id, invitation = %id, "api.sharing.accepted");
    Ok(StatusCode::NO_CONTENT)
}

/// Declines an open invitation.
#[utoipa::path(
    delete,
    path = "/v1/invitations/{id}",
    tag = "sharing",
    operation_id = "declineInvitation",
    security(("bearerAuth" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = NO_CONTENT, description = "Declined"),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such open invitation", body = ErrorResponse),
    )
)]
async fn decline(
    State(state): State<AppState>,
    caller: Caller,
    PathParams(id): PathParams<Uuid>,
) -> Result<StatusCode, HttpError> {
    state.sharing.decline(caller.user_id, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

fn role(value: &str) -> Result<Role, DomainError> {
    value
        .parse()
        .map_err(|_| DomainError::validation("Choose editor or viewer.").with_field("role"))
}

fn response<T>(items: Vec<T>) -> ListResponse<T> {
    ListResponse {
        total: items.len() as u64,
        items,
    }
}

/// The display names of these accounts.
pub(super) async fn names(
    state: &AppState,
    users: impl Iterator<Item = Uuid>,
) -> Result<HashMap<Uuid, String>, HttpError> {
    let mut ids: Vec<Uuid> = users.collect();
    ids.sort_unstable();
    ids.dedup();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let ids: Vec<UserId> = ids.into_iter().map(UserId::from).collect();
    let users = state.auth.service().users(&ids).await?;
    Ok(users
        .into_iter()
        .map(|user| (user.id.as_uuid(), user.display_name.as_str().to_owned()))
        .collect())
}

#[cfg(test)]
#[path = "../../tests/routes/sharing.rs"]
mod tests;
