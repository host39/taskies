use taskies_domain::Task;

use crate::CaldavError;
use crate::dav::{DavResponse, Multistatus};
use crate::fixtures::{NEXTCLOUD, TASKS_ORG};
use crate::mapping::{Mapping, read};
use crate::sync::{
    DavRequest, Method, Outgoing, Pull, SyncItem, SyncState, confirm, merge, plan_listing,
    plan_sync, push, resolve,
};

const NOW: i64 = 1_796_376_600_000; // 2026-12-04T09:30:00Z
const NEXTCLOUD_ID: &str = "4f2b3c9e-8a7d-4e21-9b0c-1d2e3f4a5b6c";
const TASKS_ORG_ID: &str = "2617748319384625012";

fn mapping() -> Mapping {
    Mapping {
        project_id: "work".to_owned(),
        zone: None,
        labels: Vec::new(),
        now: NOW,
        ..Mapping::default()
    }
}

fn item(etag: &str, task_id: &str, ics: &str) -> SyncItem {
    SyncItem {
        etag: etag.to_owned(),
        task_id: task_id.to_owned(),
        ics: ics.to_owned(),
        rule: None,
    }
}

fn listed(href: &str, etag: &str) -> DavResponse {
    DavResponse {
        href: href.to_owned(),
        etag: Some(etag.to_owned()),
        ..DavResponse::default()
    }
}

fn fetched(href: &str, etag: &str, data: &str) -> DavResponse {
    DavResponse {
        data: Some(data.to_owned()),
        ..listed(href, etag)
    }
}

/// A calendar that holds the Nextcloud task at `nc.ics`.
fn state() -> SyncState {
    let mut state = SyncState::new("https://dav.example.com/cal/tasks/");
    state.ctag = Some("c1".to_owned());
    state.items.insert(
        "/cal/tasks/nc.ics".to_owned(),
        item("\"n1\"", NEXTCLOUD_ID, NEXTCLOUD),
    );
    state
}

fn remote(ics: &str) -> Task {
    read(ics, &mapping(), None).expect("reads").task
}

#[test]
fn a_new_state_keeps_the_canonical_path() {
    assert_eq!(
        SyncState::new("https://dav.example.com/cal/My Tasks/").href,
        "/cal/My%20Tasks/"
    );
}

#[test]
fn staleness_follows_the_token_then_the_ctag() {
    let mut state = state();
    assert!(!state.is_stale(Some("c1"), None));
    assert!(state.is_stale(Some("c2"), None));
    assert!(state.is_stale(None, None));
    state.sync_token = Some("t1".to_owned());
    assert!(!state.is_stale(Some("c2"), Some("t1")));
    assert!(state.is_stale(Some("c1"), Some("t2")));
}

#[test]
fn a_listing_fetches_new_and_changed_and_removes_missing() {
    let mut state = state();
    state
        .items
        .insert("/cal/tasks/old.ics".to_owned(), item("\"o1\"", "old", ""));
    state
        .items
        .insert("/cal/tasks/same.ics".to_owned(), item("\"s1\"", "same", ""));
    let listing = Multistatus {
        responses: vec![
            DavResponse {
                href: "/cal/tasks/".to_owned(),
                collection: true,
                ..DavResponse::default()
            },
            listed("/cal/tasks/nc.ics", "\"n2\""),
            listed("https://dav.example.com/cal/tasks/same.ics", "\"s1\""),
            listed("/cal/tasks/new.ics", "\"x1\""),
        ],
        sync_token: None,
    };
    let pull = plan_listing(&state, &listing, Some("c2".to_owned()));
    assert_eq!(pull.fetch, ["/cal/tasks/nc.ics", "/cal/tasks/new.ics"]);
    assert_eq!(pull.removed, ["/cal/tasks/old.ics"]);
    assert_eq!(pull.ctag.as_deref(), Some("c2"));
}

#[test]
fn a_sync_report_fetches_changes_and_removes_404s() {
    let state = state();
    let report = Multistatus {
        responses: vec![
            listed("/cal/tasks/nc.ics", "\"n1\""),
            listed("/cal/tasks/new.ics", "\"x1\""),
            DavResponse {
                href: "/cal/tasks/nc.ics".to_owned(),
                status: Some(404),
                ..DavResponse::default()
            },
            DavResponse {
                href: "/cal/tasks/never-seen.ics".to_owned(),
                status: Some(404),
                ..DavResponse::default()
            },
            DavResponse {
                href: "/cal/tasks/".to_owned(),
                status: Some(507),
                ..DavResponse::default()
            },
        ],
        sync_token: Some("t2".to_owned()),
    };
    let pull = plan_sync(&state, &report);
    assert_eq!(pull.fetch, ["/cal/tasks/new.ics"]);
    assert_eq!(pull.removed, ["/cal/tasks/nc.ics"]);
    assert_eq!(pull.sync_token.as_deref(), Some("t2"));
    assert!(pull.more);
}

#[test]
fn merging_stores_new_tasks_and_their_labels() {
    let pull = Pull {
        fetch: vec!["/cal/tasks/to.ics".to_owned()],
        sync_token: Some("t2".to_owned()),
        ..Pull::default()
    };
    let ics = NEXTCLOUD.replace(NEXTCLOUD_ID, "fresh");
    let pulled = merge(
        SyncState::new("/cal/tasks/"),
        &pull,
        &[fetched("/cal/tasks/to.ics", "\"t1\"", &ics)],
        &[],
        &[],
        &mapping(),
    )
    .expect("complete multiget");
    assert_eq!(pulled.tasks.len(), 1);
    assert_eq!(pulled.tasks[0].id, "fresh");
    assert_eq!(pulled.labels.len(), 2);
    assert_eq!(pulled.state.sync_token.as_deref(), Some("t2"));
    let stored = &pulled.state.items["/cal/tasks/to.ics"];
    assert_eq!(stored.etag, "\"t1\"");
    assert_eq!(stored.task_id, "fresh");
    assert_eq!(stored.ics, ics);
}

#[test]
fn a_newer_server_copy_replaces_a_pending_local_change() {
    let mut local = remote(NEXTCLOUD);
    local.title = "Local edit".to_owned();
    local.updated_at = 1_796_000_000_000; // before the server's LAST-MODIFIED
    let changed = NEXTCLOUD.replace(
        "LAST-MODIFIED:20261201T173045Z",
        "LAST-MODIFIED:20261203T080000Z",
    );
    let pull = Pull {
        fetch: vec!["/cal/tasks/nc.ics".to_owned()],
        ..Pull::default()
    };
    let pulled = merge(
        state(),
        &pull,
        &[fetched("/cal/tasks/nc.ics", "\"n2\"", &changed)],
        &[local],
        &[NEXTCLOUD_ID.to_owned()],
        &mapping(),
    )
    .expect("complete multiget");
    assert_eq!(pulled.tasks.len(), 1);
    assert_eq!(
        pulled.tasks[0].title,
        "Prepare the quarterly report, draft 2"
    );
    assert_eq!(pulled.dropped, [NEXTCLOUD_ID]);
}

#[test]
fn a_newer_local_change_survives_and_rebases() {
    let mut local = remote(NEXTCLOUD);
    local.title = "Local edit".to_owned();
    local.updated_at = NOW;
    let changed = NEXTCLOUD.replace("X-OC-HIDESUBTASKS:0", "X-OC-HIDESUBTASKS:1");
    let pull = Pull {
        fetch: vec!["/cal/tasks/nc.ics".to_owned()],
        ..Pull::default()
    };
    let pulled = merge(
        state(),
        &pull,
        &[fetched("/cal/tasks/nc.ics", "\"n2\"", &changed)],
        std::slice::from_ref(&local),
        &[NEXTCLOUD_ID.to_owned()],
        &mapping(),
    )
    .expect("complete multiget");
    assert!(pulled.tasks.is_empty());
    assert!(pulled.dropped.is_empty());
    let stored = &pulled.state.items["/cal/tasks/nc.ics"];
    assert_eq!(stored.etag, "\"n2\"");
    // The push then uploads the local edit on top of the server's new copy.
    let plan = push(
        &pulled.state,
        &[Outgoing {
            task_id: local.id.clone(),
            task: Some(local),
        }],
        &mapping(),
    );
    let body = plan.requests[0].body.as_deref().expect("body");
    assert_eq!(plan.requests[0].if_match.as_deref(), Some("\"n2\""));
    assert!(body.contains("SUMMARY:Local edit\r\n"));
    assert!(body.contains("X-OC-HIDESUBTASKS:1\r\n"));
}

#[test]
fn removals_delete_tasks_unless_changed_here() {
    let local = remote(NEXTCLOUD);
    let pull = Pull {
        removed: vec!["/cal/tasks/nc.ics".to_owned()],
        ..Pull::default()
    };
    let pulled = merge(
        state(),
        &pull,
        &[],
        std::slice::from_ref(&local),
        &[],
        &mapping(),
    )
    .expect("confirmed removal");
    assert_eq!(pulled.deleted, [NEXTCLOUD_ID]);
    assert!(pulled.state.items.is_empty());

    let kept = merge(
        state(),
        &pull,
        &[],
        std::slice::from_ref(&local),
        &[NEXTCLOUD_ID.to_owned()],
        &mapping(),
    )
    .expect("confirmed removal");
    assert!(kept.deleted.is_empty());
    assert!(kept.state.items.is_empty());
    let plan = push(
        &kept.state,
        &[Outgoing {
            task_id: local.id.clone(),
            task: Some(local),
        }],
        &mapping(),
    );
    assert!(plan.requests[0].if_none_match);
}

#[test]
fn a_task_moved_to_another_href_is_not_deleted() {
    let pull = Pull {
        fetch: vec!["/cal/tasks/renamed.ics".to_owned()],
        removed: vec!["/cal/tasks/nc.ics".to_owned()],
        ..Pull::default()
    };
    let pulled = merge(
        state(),
        &pull,
        &[fetched("/cal/tasks/renamed.ics", "\"r1\"", NEXTCLOUD)],
        &[remote(NEXTCLOUD)],
        &[],
        &mapping(),
    )
    .expect("complete multiget");
    assert!(pulled.deleted.is_empty());
    assert_eq!(pulled.state.items.len(), 1);
    assert!(pulled.state.items.contains_key("/cal/tasks/renamed.ics"));
}

#[test]
fn an_incomplete_multiget_does_not_merge_or_advance() {
    const HREF: &str = "/cal/tasks/nc.ics";
    let mut start = state();
    start.sync_token = Some("t1".to_owned());
    let local = remote(NEXTCLOUD);
    let pull = Pull {
        fetch: vec![HREF.to_owned(), "/cal/tasks/to.ics".to_owned()],
        sync_token: Some("t2".to_owned()),
        ctag: Some("c2".to_owned()),
        ..Pull::default()
    };
    for (description, incomplete) in [
        ("no data", Some(listed(HREF, "\"n2\""))),
        (
            "transient status",
            Some(DavResponse {
                status: Some(503),
                ..listed(HREF, "\"n2\"")
            }),
        ),
        ("omitted row", None),
    ] {
        let mut fetched = vec![fetched("/cal/tasks/to.ics", "\"t1\"", TASKS_ORG)];
        fetched.extend(incomplete);
        assert_eq!(
            merge(
                start.clone(),
                &pull,
                &fetched,
                std::slice::from_ref(&local),
                &[NEXTCLOUD_ID.to_owned()],
                &mapping(),
            ),
            Err(CaldavError::IncompleteMultiget),
            "{description}"
        );
    }

    let retried = merge(
        start,
        &pull,
        &[
            fetched(
                "https://dav.example.com/cal/tasks/nc.ics",
                "\"n2\"",
                NEXTCLOUD,
            ),
            fetched("/cal/tasks/to.ics", "\"t1\"", TASKS_ORG),
            DavResponse {
                href: "/cal/tasks/unrequested.ics".to_owned(),
                status: Some(503),
                ..DavResponse::default()
            },
        ],
        &[local],
        &[NEXTCLOUD_ID.to_owned()],
        &mapping(),
    )
    .expect("complete retry");
    assert_eq!(retried.state.sync_token.as_deref(), Some("t2"));
    assert_eq!(retried.state.ctag.as_deref(), Some("c2"));
    assert_eq!(retried.state.items[HREF].etag, "\"n2\"");
    assert!(retried.deleted.is_empty());
}

#[test]
fn unreadable_and_missing_resources() {
    let pull = Pull {
        fetch: vec![
            "/cal/tasks/bad.ics".to_owned(),
            "/cal/tasks/nc.ics".to_owned(),
        ],
        ..Pull::default()
    };
    let pulled = merge(
        state(),
        &pull,
        &[
            fetched("/cal/tasks/bad.ics", "\"b\"", "not a calendar"),
            DavResponse {
                href: "/cal/tasks/nc.ics".to_owned(),
                status: Some(404),
                ..DavResponse::default()
            },
        ],
        &[remote(NEXTCLOUD)],
        &[],
        &mapping(),
    )
    .expect("complete multiget with an unreadable entry");
    assert_eq!(pulled.errors.len(), 1);
    assert_eq!(pulled.errors[0].href, "/cal/tasks/bad.ics");
    assert_eq!(pulled.state.items["/cal/tasks/bad.ics"].task_id, "");
    assert_eq!(pulled.deleted, [NEXTCLOUD_ID]);
}

#[test]
fn pushing_plans_puts_and_deletes() {
    let mut state = state();
    state.items.insert(
        "/cal/tasks/to.ics".to_owned(),
        item("\"t1\"", TASKS_ORG_ID, TASKS_ORG),
    );
    let read = read(NEXTCLOUD, &mapping(), None).expect("reads");
    let mut mapping = mapping();
    mapping.labels = read.labels;
    let unchanged = read.task;
    let mut new = unchanged.clone();
    new.id = "brand-new".to_owned();
    let plan = push(
        &state,
        &[
            Outgoing {
                task_id: unchanged.id.clone(),
                task: Some(unchanged),
            },
            Outgoing {
                task_id: new.id.clone(),
                task: Some(new),
            },
            Outgoing {
                task_id: TASKS_ORG_ID.to_owned(),
                task: None,
            },
            Outgoing {
                task_id: "never-uploaded".to_owned(),
                task: None,
            },
        ],
        &mapping,
    );
    assert_eq!(plan.unchanged, [NEXTCLOUD_ID, "never-uploaded"]);
    assert_eq!(plan.requests.len(), 2);
    let put = &plan.requests[0];
    assert_eq!(
        (put.method, put.href.as_str()),
        (Method::Put, "/cal/tasks/brand-new.ics")
    );
    assert!(put.if_none_match);
    assert_eq!(put.if_match, None);
    assert!(
        put.body
            .as_deref()
            .is_some_and(|body| body.contains("UID:brand-new\r\n"))
    );
    let delete = &plan.requests[1];
    assert_eq!(
        (delete.method, delete.href.as_str()),
        (Method::Delete, "/cal/tasks/to.ics")
    );
    assert_eq!(delete.if_match.as_deref(), Some("\"t1\""));
}

#[test]
fn confirming_records_the_new_etag() {
    let request = DavRequest {
        method: Method::Put,
        href: "/cal/tasks/brand-new.ics".to_owned(),
        task_id: "brand-new".to_owned(),
        if_none_match: true,
        body: Some("BODY".to_owned()),
        ..DavRequest::default()
    };
    let state = confirm(state(), &request, Some("\"b1\"".to_owned()));
    assert_eq!(
        state.items["/cal/tasks/brand-new.ics"],
        item("\"b1\"", "brand-new", "BODY")
    );
    let delete = DavRequest {
        method: Method::Delete,
        href: "/cal/tasks/nc.ics".to_owned(),
        ..DavRequest::default()
    };
    let state = confirm(state, &delete, None);
    assert_eq!(state.items.len(), 1);
}

fn put(body: &str) -> DavRequest {
    DavRequest {
        method: Method::Put,
        href: "/cal/tasks/nc.ics".to_owned(),
        task_id: NEXTCLOUD_ID.to_owned(),
        if_match: Some("\"n1\"".to_owned()),
        if_none_match: false,
        body: Some(body.to_owned()),
    }
}

#[test]
fn a_conflict_goes_to_the_later_change() {
    let server = NEXTCLOUD.replace(
        "LAST-MODIFIED:20261201T173045Z",
        "LAST-MODIFIED:20261203T080000Z",
    );
    let current = fetched("/cal/tasks/nc.ics", "\"n3\"", &server);

    let mut newer = remote(NEXTCLOUD);
    newer.title = "Newer here".to_owned();
    newer.updated_at = NOW;
    let resolved = resolve(
        state(),
        &put("old"),
        Some(&current),
        Some(&newer),
        &mapping(),
    )
    .expect("readable conflict");
    let retry = resolved.retry.expect("retries");
    assert_eq!(retry.if_match.as_deref(), Some("\"n3\""));
    assert!(
        retry
            .body
            .as_deref()
            .is_some_and(|body| body.contains("SUMMARY:Newer here\r\n"))
    );
    assert_eq!(resolved.task, None);
    assert_eq!(resolved.state.items["/cal/tasks/nc.ics"].etag, "\"n3\"");

    let mut older = newer.clone();
    older.updated_at = 1_796_000_000_000;
    let resolved = resolve(
        state(),
        &put("old"),
        Some(&current),
        Some(&older),
        &mapping(),
    )
    .expect("readable conflict");
    assert_eq!(resolved.retry, None);
    assert_eq!(
        resolved.task.map(|task| task.title).as_deref(),
        Some("Prepare the quarterly report, draft 2")
    );
}

#[test]
fn a_conflict_read_without_valid_data_and_etag_cannot_settle_the_write() {
    let href = "/cal/tasks/nc.ics";
    let local = remote(NEXTCLOUD);
    let status_error = DavResponse {
        status: Some(503),
        ..listed(href, "\"n2\"")
    };
    let no_etag = DavResponse {
        data: Some(NEXTCLOUD.to_owned()),
        href: href.to_owned(),
        ..DavResponse::default()
    };
    let malformed = fetched(href, "\"n2\"", "not a calendar");
    for response in [status_error, no_etag, malformed] {
        assert!(
            resolve(
                state(),
                &put("pending"),
                Some(&response),
                Some(&local),
                &mapping()
            )
            .is_err()
        );
    }
}

#[test]
fn a_change_to_a_deleted_resource_is_uploaded_as_new() {
    let local = remote(NEXTCLOUD);
    let response = DavResponse {
        status: Some(404),
        ..DavResponse::default()
    };
    let resolved = resolve(
        state(),
        &put("body"),
        Some(&response),
        Some(&local),
        &mapping(),
    )
    .expect("confirmed deletion");
    let retry = resolved.retry.expect("retries");
    assert!(retry.if_none_match);
    assert_eq!(retry.if_match, None);
    assert!(resolved.state.items.is_empty());
}

#[test]
fn a_server_edit_beats_a_local_deletion() {
    let delete = DavRequest {
        method: Method::Delete,
        href: "/cal/tasks/nc.ics".to_owned(),
        task_id: NEXTCLOUD_ID.to_owned(),
        if_match: Some("\"n1\"".to_owned()),
        ..DavRequest::default()
    };
    let current = fetched("/cal/tasks/nc.ics", "\"n2\"", NEXTCLOUD);
    let resolved =
        resolve(state(), &delete, Some(&current), None, &mapping()).expect("readable conflict");
    assert_eq!(resolved.retry, None);
    assert_eq!(
        resolved.task.map(|task| task.id).as_deref(),
        Some(NEXTCLOUD_ID)
    );
    assert_eq!(resolved.labels.len(), 2);
}
