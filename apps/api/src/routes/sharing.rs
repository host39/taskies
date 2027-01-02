//! Who is in a shared list (`docs/sync.md`, "Shared Lists"), mounted under `/api` behind rsauth's
//! guard. The records of a shared list travel with sync; these routes only change its people.

mod inventory;

use std::collections::{BTreeMap, HashMap};
use std::fmt;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use rsauth::contracts::{DetailsResponse, SharingChanged, SharingChangesRequest};
use rsauth::{AuthUser, GroupId, MAX_MEMBERS, UserId};
use serde::de::{Error as _, IgnoredAny, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use taskies_contracts::{
    CleanListKeysRequest, ErrorResponse, FindPersonRequest, FoundPerson, InviteMemberRequest,
    InvitedMember, ListInvitation, ListMember, ListResponse, MemberRoleRequest,
    RemoveMemberRequest, RemovedMember, SavedKeys,
};
use taskies_core::domains::sharing::{group_of, list_group};
use taskies_core::{DomainError, NewMember, Role, encrypted};
use taskies_database::repositories::SqlxShareRepository;
use taskies_domain::sync::INBOX_ID;
use taskies_middleware::{Caller, HttpError, JsonBody, PathParams, QueryParams};
use utoipa::ToSchema;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use crate::config::AppState;
use crate::helpers::groups::{self, Change};

/// Shown for an account that was deleted while the request ran.
const UNKNOWN: &str = "Unknown";
pub(super) const KEY_BODY_LIMIT: usize = 12 * 1024 * 1024;
const MAX_LIST_SEEDS: usize = 2_000;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .merge(inventory::router())
        .routes(routes!(members, invite))
        .routes(routes!(find_person))
        .routes(routes!(set_role))
        .routes(routes!(remove))
        .routes(routes!(clean_list_keys))
        .routes(routes!(invitations, decline_all))
        .routes(routes!(accept))
        .routes(routes!(decline))
}

pub(super) fn key_routes() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(change_list_keys))
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct ListKeyChanges {
    keys: SharingChangesRequest,
    #[serde(default, deserialize_with = "list_seeds")]
    #[schema(max_items = 2000)]
    lists: Vec<String>,
}

fn list_seeds<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    struct ListSeeds;

    impl<'de> Visitor<'de> for ListSeeds {
        type Value = Vec<String>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(formatter, "a list of at most {MAX_LIST_SEEDS} list IDs")
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut values: A) -> Result<Self::Value, A::Error> {
            let mut lists = Vec::new();
            while lists.len() < MAX_LIST_SEEDS {
                let Some(list) = values.next_element()? else {
                    return Ok(lists);
                };
                lists.push(list);
            }
            if values.next_element::<IgnoredAny>()?.is_some() {
                return Err(A::Error::custom(format_args!(
                    "a list has at most {MAX_LIST_SEEDS} list IDs"
                )));
            }
            Ok(lists)
        }
    }

    deserializer.deserialize_seq(ListSeeds)
}

#[utoipa::path(
    post,
    path = "/v1/lists/keys",
    tag = "sharing",
    operation_id = "changeListKeys",
    security(("bearerAuth" = [])),
    request_body = ListKeyChanges,
    responses(
        (status = OK, description = "The key changes and list identifiers committed", body = DetailsResponse<SharingChanged>),
        (status = BAD_REQUEST, description = "Invalid list key change", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = CONFLICT, description = "The key changes conflict with saved state", body = ErrorResponse),
    )
)]
async fn change_list_keys(
    State(state): State<AppState>,
    caller: Caller,
    user: AuthUser,
    JsonBody(body): JsonBody<ListKeyChanges>,
) -> Result<Json<DetailsResponse<SharingChanged>>, HttpError> {
    let reservations = list_reservations(caller.user_id, body.lists, &body.keys)?;
    let saved = state
        .list_writes
        .save(&user.into_principal(), &body.keys.into(), &reservations)
        .await?;
    Ok(Json(DetailsResponse {
        data: SharingChanged {
            history: saved.history.to_string(),
            position: saved.position,
            revision: saved.revision,
        },
    }))
}

fn list_reservations(
    owner: Uuid,
    lists: Vec<String>,
    keys: &SharingChangesRequest,
) -> Result<Vec<(Uuid, String)>, DomainError> {
    let invalid =
        || DomainError::validation("Name the list for each new list key.").with_field("lists");
    if !keys.delete.is_empty() {
        return Err(
            DomainError::validation("List keys are retained after deleting a list.")
                .with_field("keys"),
        );
    }
    let new = keys.groups.iter().filter(|group| group.new);
    if lists.len() != new.clone().count() {
        return Err(invalid());
    }
    let owner = owner.to_string();
    let mut groups = BTreeMap::new();
    for list in lists {
        if list == INBOX_ID || !(1..=200).contains(&list.chars().count()) {
            return Err(invalid());
        }
        let group = Uuid::parse_str(&list_group(&owner, &list)).map_err(|_| invalid())?;
        if groups.insert(group, list).is_some() {
            return Err(invalid());
        }
    }
    new.map(|group| {
        if group.own.as_ref().is_some_and(|own| own.parent.is_some()) {
            return Err(invalid());
        }
        let id = Uuid::parse_str(&group.id).map_err(|_| invalid())?;
        let list = groups.remove(&id).ok_or_else(invalid)?;
        Ok((id, list))
    })
    .collect()
}

#[utoipa::path(
    post,
    path = "/v1/lists/cleanup-keys",
    tag = "sharing",
    operation_id = "cleanListKeys",
    security(("bearerAuth" = [])),
    request_body = CleanListKeysRequest,
    responses(
        (status = OK, description = "The key changes committed", body = SavedKeys),
        (status = BAD_REQUEST, description = "Invalid cleanup batch", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = CONFLICT, description = "The group keys or memberships changed", body = ErrorResponse),
    )
)]
async fn clean_list_keys(
    State(state): State<AppState>,
    caller: Caller,
    user: AuthUser,
    JsonBody(body): JsonBody<CleanListKeysRequest>,
) -> Result<Json<SavedKeys>, HttpError> {
    let invalid = || DomainError::validation("The list key cleanup is invalid.");
    let Some(Change::Save(changes)) = Change::parse(Some(body.keys))? else {
        return Err(invalid().into());
    };
    if changes.groups.is_empty() || !changes.delete.is_empty() {
        return Err(invalid().into());
    }
    let absent: HashMap<_, _> = body
        .absent
        .into_iter()
        .map(|entry| (entry.group.to_string(), entry.people))
        .collect();
    let mut groups = Vec::new();
    let mut people = Vec::new();
    for edit in &changes.groups {
        let members = absent.get(&edit.id).ok_or_else(invalid)?;
        if edit.new || members.is_empty() || members.len() > MAX_MEMBERS {
            return Err(invalid().into());
        }
        groups.extend(std::iter::repeat_n(edit.id.clone(), members.len()));
        people.extend_from_slice(members);
    }

    let (keys, answer) = groups::step(
        &state.auth,
        user.into_principal(),
        Some(Change::Save(changes)),
    );
    let changed = SqlxShareRepository::new(state.db)
        .clean_keys(caller.user_id, &groups, &people, keys)
        .await;
    Ok(Json(answer.finish(changed)?.ok_or_else(invalid)?))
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
    let mut names = names(
        &state,
        members
            .iter()
            .filter(|member| member.invited_as.is_none())
            .map(|member| member.user),
    )
    .await?;
    let items: Vec<_> = members
        .into_iter()
        .map(|member| {
            let joined = member.invited_as.is_none();
            let person = names.remove(&member.user);
            let name = member
                .invited_as
                .or_else(|| person.as_ref().map(|name| name.display.clone()))
                .unwrap_or_else(|| UNKNOWN.to_owned());
            ListMember {
                id: member.user.to_string(),
                role: member.role.to_string(),
                joined,
                you: member.user == caller.user_id,
                name,
                username: person.map(|name| name.username),
            }
        })
        .collect();
    Ok(Json(ListResponse {
        total: items.len() as u64,
        items,
    }))
}

/// Finds an account without inviting it.
#[utoipa::path(
    post,
    path = "/v1/lists/{listId}/people",
    tag = "sharing",
    operation_id = "findPerson",
    security(("bearerAuth" = [])),
    params(("listId" = String, Path)),
    request_body = FindPersonRequest,
    responses(
        (status = OK, description = "Account found", body = FoundPerson),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = FORBIDDEN, description = "The caller is not the owner", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such list", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "The account cannot be invited", body = ErrorResponse),
        (status = TOO_MANY_REQUESTS, description = "Too many account lookups", body = ErrorResponse),
    )
)]
async fn find_person(
    State(state): State<AppState>,
    caller: Caller,
    PathParams(list): PathParams<String>,
    JsonBody(body): JsonBody<FindPersonRequest>,
) -> Result<Json<FoundPerson>, HttpError> {
    state.sharing.check_invite(caller.user_id, &list).await?;
    let name = body.account.trim();
    let user = state
        .auth
        .service()
        .find_user(name)
        .await?
        .ok_or_else(account_not_found)?;
    Ok(Json(FoundPerson {
        id: user.id.to_string(),
        name: name.to_owned(),
    }))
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
        (status = CREATED, description = "Invited", body = InvitedMember),
        (status = BAD_REQUEST, description = "Unknown role, or the caller's own account (`VALIDATION_ERROR`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = FORBIDDEN, description = "The caller is not the owner", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such list", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "`ACCOUNT_NOT_FOUND`, `ALREADY_MEMBER`, `TOO_MANY_MEMBERS`, `INBOX_NOT_SHARED`, `LIST_NOT_ENCRYPTED`, `MEMBER_NOT_ENCRYPTED` or `MEMBER_ENCRYPTED`", body = ErrorResponse),
        (status = CONFLICT, description = "The group keys changed (`SHARING_CONFLICT`)", body = ErrorResponse),
        (status = TOO_MANY_REQUESTS, description = "The account has too many open invitations (`TOO_MANY_INVITATIONS`)", body = ErrorResponse),
    )
)]
async fn invite(
    State(state): State<AppState>,
    caller: Caller,
    user: AuthUser,
    PathParams(list): PathParams<String>,
    JsonBody(body): JsonBody<InviteMemberRequest>,
) -> Result<(StatusCode, Json<InvitedMember>), HttpError> {
    let role = role(&body.role)?;
    // Before the lookup, so only the owner of a list learns whether an account exists.
    state.sharing.may_invite(caller.user_id, &list).await?;
    let handle = body.account.trim();
    let account = state
        .auth
        .service()
        .find_user(handle)
        .await?
        .filter(|account| account.id.as_uuid() == body.id)
        .ok_or_else(account_not_found)?;
    let member = NewMember {
        user: account.id.as_uuid(),
        role,
        invited_as: handle.to_owned(),
    };
    let (keys, answer) = groups::step(
        &state.auth,
        user.into_principal(),
        Change::parse(body.keys)?,
    );
    let membership = state
        .sharing
        .invite(caller.user_id, &list, member, keys)
        .await;
    let keys = answer.finish(membership)?;
    tracing::info!(user_id = %caller.user_id, member_id = %account.id, "api.sharing.invited");
    let invited = ListMember {
        id: account.id.to_string(),
        name: handle.to_owned(),
        username: None,
        role: role.to_string(),
        joined: false,
        you: false,
    };
    Ok((
        StatusCode::CREATED,
        Json(InvitedMember {
            member: invited,
            keys,
        }),
    ))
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
    post,
    path = "/v1/lists/{listId}/members/{accountId}/remove",
    tag = "sharing",
    operation_id = "removeMember",
    security(("bearerAuth" = [])),
    params(
        ("listId" = String, Path, description = "The project id of the list"),
        ("accountId" = Uuid, Path),
    ),
    request_body = RemoveMemberRequest,
    responses(
        (status = OK, description = "Removed", body = RemovedMember),
        (status = BAD_REQUEST, description = "Invalid key change", body = ErrorResponse),
        (status = CONFLICT, description = "The group keys changed (`SHARING_CONFLICT`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = FORBIDDEN, description = "A member may only remove themselves", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such list or member", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "The owner cannot leave (`OWNER_STAYS`)", body = ErrorResponse),
    )
)]
async fn remove(
    State(state): State<AppState>,
    caller: Caller,
    user: AuthUser,
    PathParams((list, account)): PathParams<(String, Uuid)>,
    JsonBody(body): JsonBody<RemoveMemberRequest>,
) -> Result<Json<RemovedMember>, HttpError> {
    let (keys, answer) = groups::step(
        &state.auth,
        user.into_principal(),
        Change::parse(body.keys)?,
    );
    let membership = state
        .sharing
        .remove(caller.user_id, &list, account, keys)
        .await;
    let keys = answer.finish(membership)?;
    tracing::info!(user_id = %caller.user_id, member_id = %account, "api.sharing.removed");
    Ok(Json(RemovedMember { keys }))
}

#[derive(Deserialize)]
struct Page {
    #[serde(default)]
    offset: usize,
}

/// A page of the caller's open invitations.
#[utoipa::path(
    get,
    path = "/v1/invitations",
    tag = "sharing",
    operation_id = "listInvitations",
    security(("bearerAuth" = [])),
    params(("offset" = Option<usize>, Query, description = "How many of the oldest to leave out")),
    responses(
        (status = OK, description = "Oldest first. `total` counts all of them.", body = ListResponse<ListInvitation>),
        (status = BAD_REQUEST, description = "Invalid offset (`VALIDATION_ERROR`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
    )
)]
async fn invitations(
    State(state): State<AppState>,
    caller: Caller,
    QueryParams(page): QueryParams<Page>,
) -> Result<Json<ListResponse<ListInvitation>>, HttpError> {
    let total = state.sharing.invitation_count(caller.user_id).await? as u64;
    let open = state
        .sharing
        .invitations(caller.user_id, page.offset)
        .await?;
    let names = names(&state, open.iter().map(|invitation| invitation.owner)).await?;
    let items = open
        .into_iter()
        .map(|invitation| {
            let sealed = encrypted(&invitation.project);
            let name = invitation.project.get("name").and_then(Value::as_str);
            let owner = names.get(&invitation.owner);
            ListInvitation {
                id: invitation.id.to_string(),
                list: invitation.list,
                name: name.filter(|_| !sealed).map(str::to_owned),
                owner: invitation.owner.to_string(),
                owner_name: owner.map_or_else(|| UNKNOWN.to_owned(), |name| name.display.clone()),
                owner_username: owner.map(|name| name.username.clone()),
                role: invitation.role.to_string(),
                project: sealed.then_some(invitation.project),
            }
        })
        .collect();
    Ok(Json(ListResponse { items, total }))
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
    user: AuthUser,
    PathParams(id): PathParams<Uuid>,
) -> Result<StatusCode, HttpError> {
    let invitation = state.sharing.invitation(caller.user_id, id).await?;
    let change = group_of(&invitation.project)
        .map(|group| GroupId::parse(group, "group").map(Change::Accept))
        .transpose()
        .map_err(|_| groups::key_not_accepted())?;
    let (keys, answer) = groups::step(&state.auth, user.into_principal(), change);
    let membership = state.sharing.accept(caller.user_id, id, keys).await;
    answer.finish(membership)?;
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

#[utoipa::path(
    delete,
    path = "/v1/invitations",
    tag = "sharing",
    operation_id = "declineAllInvitations",
    security(("bearerAuth" = [])),
    responses(
        (status = NO_CONTENT, description = "All open invitations declined"),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
    )
)]
async fn decline_all(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<StatusCode, HttpError> {
    state
        .list_writes
        .decline_all(&user.into_principal())
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

fn account_not_found() -> DomainError {
    DomainError::business_rule(
        "No account here has this username or email address.",
        "ACCOUNT_NOT_FOUND",
    )
}

fn role(value: &str) -> Result<Role, DomainError> {
    value
        .parse()
        .map_err(|_| DomainError::validation("Choose editor or viewer.").with_field("role"))
}

pub(super) struct AccountName {
    pub display: String,
    pub username: String,
}

pub(super) async fn names(
    state: &AppState,
    users: impl Iterator<Item = Uuid>,
) -> Result<HashMap<Uuid, AccountName>, HttpError> {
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
        .map(|user| {
            (
                user.id.as_uuid(),
                AccountName {
                    display: user.display_name.as_str().to_owned(),
                    username: user.username.as_str().to_owned(),
                },
            )
        })
        .collect())
}

#[cfg(test)]
#[path = "../../tests/routes/sharing.rs"]
mod tests;
