//! An editor changed only alarms after a local title edit. Do not lose either change.

use taskies_caldav::{
    DavResponse, Mapping, Outgoing, Pull, SyncItem, SyncState, merge, push, read, resolve,
};

const HREF: &str = "/calendar/desk.ics";
const LOCAL: &str = "Reschedule plumber";
const OLD: &str = "Call the plumber";
const ALARM: &str = "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER;RELATED=END:-PT15M\r\nDESCRIPTION:Desk reminder\r\nEND:VALARM\r\n";

fn original() -> String {
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:desk\r\nSUMMARY:{OLD}\r\n\
         LAST-MODIFIED:20261201T100000Z\r\nDTSTAMP:20261201T100000Z\r\nSEQUENCE:1\r\n\
         DUE:20261215T120000Z\r\nX-KEEP:original\r\n{ALARM}END:VTODO\r\nEND:VCALENDAR\r\n"
    )
}

fn newer() -> String {
    original()
        .replace("20261201T100000Z", "20261210T100000Z")
        .replace("SEQUENCE:1", "SEQUENCE:2")
}

fn check(data: &str, retain: bool) {
    let base = original();
    let mapping = Mapping::default();
    let mut local = read(&base, &mapping, None).expect("task").task;
    LOCAL.clone_into(&mut local.title);
    local.updated_at += 86_400_000;
    let mut state = SyncState::new("/calendar/");
    state.items.insert(
        HREF.to_owned(),
        SyncItem {
            task_id: local.id.clone(),
            etag: "\"before\"".to_owned(),
            ics: base,
            rule: None,
        },
    );
    let changes = [Outgoing {
        task_id: local.id.clone(),
        task: Some(local.clone()),
    }];
    let request = push(&state, &changes, &mapping)
        .requests
        .pop()
        .expect("title edit");
    let contact = DavResponse {
        href: HREF.to_owned(),
        data: Some(data.to_owned()),
        etag: Some("\"after\"".to_owned()),
        ..DavResponse::default()
    };
    let pull = Pull {
        fetch: vec![HREF.to_owned()],
        ..Pull::default()
    };
    let pulled = merge(
        state.clone(),
        &pull,
        std::slice::from_ref(&contact),
        std::slice::from_ref(&local),
        std::slice::from_ref(&local.id),
        &mapping,
    )
    .expect("pull");
    let resolved =
        resolve(state, &request, Some(&contact), Some(&local), &mapping).expect("resolve");
    if !retain {
        assert_eq!(pulled.dropped, [local.id]);
        assert_eq!(pulled.tasks.len(), 1);
        assert!(resolved.task.is_some());
        assert!(resolved.retry.is_none());
        return;
    }
    assert!(pulled.dropped.is_empty());
    assert!(pulled.tasks.is_empty());
    let upload = push(&pulled.state, &changes, &mapping)
        .requests
        .pop()
        .expect("pending after pull");
    assert_eq!(resolved.retry.as_ref(), Some(&upload));
    assert_eq!(upload.if_match.as_deref(), Some("\"after\""));
    let body = upload.body.expect("merged upload");
    assert!(body.contains("SUMMARY:Reschedule plumber"));
    assert_eq!(body.contains("BEGIN:VALARM"), data.contains("BEGIN:VALARM"));
    assert_eq!(body.contains("END:-PT30M"), data.contains("END:-PT30M"));
    assert!(!body.contains("END:-PT15M"));
}

#[test]
fn an_alarm_change_or_removal_keeps_the_unrelated_pending_title() {
    check(&newer().replace("-PT15M", "-PT30M"), true);
    check(&newer().replace(ALARM, ""), true);
}

#[test]
fn other_server_edits_still_use_the_normal_conflict_rule() {
    let alarm = newer().replace("-PT15M", "-PT30M");
    check(&newer(), false);
    check(
        &newer().replace("Desk reminder", "Desk re\r\n minder"),
        false,
    );
    check(&alarm.replace(OLD, "Server title"), false);
    check(&alarm.replace("X-KEEP:original", "X-KEEP:changed"), false);
    check(
        &alarm.replace("VERSION:2.0", "VERSION:2.0\r\nX-TOP:changed"),
        false,
    );
    check(&alarm.replace("DUE:20261215", "DUE:20261216"), false);
}

#[test]
fn an_alarm_change_without_a_fresh_etag_cannot_trigger_an_unconditional_write() {
    let base = original();
    let mapping = Mapping::default();
    let mut local = read(&base, &mapping, None).expect("task").task;
    LOCAL.clone_into(&mut local.title);
    let mut state = SyncState::new("/calendar/");
    state.items.insert(
        HREF.to_owned(),
        SyncItem {
            task_id: local.id.clone(),
            etag: "\"before\"".to_owned(),
            ics: base,
            rule: None,
        },
    );
    let contact = DavResponse {
        href: HREF.to_owned(),
        data: Some(newer().replace("-PT15M", "-PT30M")),
        ..DavResponse::default()
    };
    let pull = Pull {
        fetch: vec![HREF.to_owned()],
        ..Pull::default()
    };
    assert!(
        merge(
            state,
            &pull,
            &[contact],
            std::slice::from_ref(&local),
            std::slice::from_ref(&local.id),
            &mapping
        )
        .is_err()
    );
}
