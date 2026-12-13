use super::*;
use crate::filter::fixtures::project;

fn in_account(id: &str, parent: Option<&str>, account: Option<&str>) -> Project {
    Project {
        account: account.map(str::to_owned),
        ..project(id, id, parent, 0.0)
    }
}

fn members() -> Members {
    Members {
        projects: vec![
            Project::inbox("inbox".to_owned(), 0),
            in_account("work", None, Some("a1")),
            in_account("child", Some("work"), None),
            in_account("grandchild", Some("child"), Some("stale")),
            in_account("home", None, None),
        ],
        tasks: vec![
            TaskLink {
                id: "t1".to_owned(),
                project_id: "grandchild".to_owned(),
            },
            TaskLink {
                id: "t2".to_owned(),
                project_id: "home".to_owned(),
            },
        ],
        home: Some("h1".to_owned()),
    }
}

fn member(kind: Kind, id: &str, project: Option<&str>, task: Option<&str>) -> Member {
    Member {
        kind,
        id: id.to_owned(),
        project_id: project.map(str::to_owned),
        task_id: task.map(str::to_owned),
    }
}

#[test]
fn sub_projects_follow_their_top_level_project() {
    let members = members();
    let index = Index::new(&members);
    assert_eq!(index.project("work").as_deref(), Some("a1"));
    assert_eq!(index.project("child").as_deref(), Some("a1"));
    assert_eq!(index.project("grandchild").as_deref(), Some("a1"));
    assert_eq!(index.project("home"), None);
    assert_eq!(index.project("missing"), None);
}

#[test]
fn the_inbox_is_always_local() {
    let mut members = members();
    members.projects[0].account = Some("a1".to_owned());
    assert_eq!(Index::new(&members).project("inbox"), None);
}

#[test]
fn records_belong_to_their_project_or_the_home_account() {
    let records = [
        member(Kind::Tasks, "t1", Some("grandchild"), None),
        member(Kind::Sections, "s1", Some("work"), None),
        member(Kind::Tasks, "t2", Some("home"), None),
        member(Kind::TimeEntries, "e1", None, Some("t1")),
        member(Kind::TimeEntries, "e2", None, Some("gone")),
        member(Kind::Labels, "l1", None, None),
        member(Kind::Settings, "settings", None, None),
        member(Kind::Tasks, "t3", None, None),
    ];
    let expected = [
        Some("a1"),
        Some("a1"),
        None,
        Some("a1"),
        None,
        Some("h1"),
        Some("h1"),
        None,
    ];
    let accounts = accounts(&records, &members());
    assert_eq!(
        accounts.iter().map(Option::as_deref).collect::<Vec<_>>(),
        expected
    );
}

#[test]
fn without_a_home_account_shared_records_stay_local() {
    let mut members = members();
    members.home = Some(String::new());
    let labels = [member(Kind::Filters, "f1", None, None)];
    assert_eq!(accounts(&labels, &members), vec![None]);
}

#[test]
fn a_parent_cycle_does_not_loop() {
    let members = Members {
        projects: vec![
            in_account("a", Some("b"), Some("x")),
            in_account("b", Some("a"), Some("y")),
        ],
        ..Members::default()
    };
    assert!(Index::new(&members).project("a").is_some());
}

#[test]
fn moves_a_project_with_its_sub_projects() {
    let projects = members().projects;
    let moved = move_project(&projects, "work", Some("a2"), 9).expect("moves");
    let ids: Vec<_> = moved.iter().map(|project| project.id.as_str()).collect();
    assert_eq!(ids, ["work", "child", "grandchild"]);
    assert!(
        moved
            .iter()
            .all(|project| project.account.as_deref() == Some("a2"))
    );
    assert!(moved.iter().all(|project| project.updated_at == 9));

    let local = move_project(&projects, "work", None, 9).expect("moves");
    assert!(local.iter().all(|project| project.account.is_none()));
}

#[test]
fn the_inbox_and_sub_projects_do_not_move_alone() {
    let projects = members().projects;
    assert!(move_project(&projects, "inbox", Some("a2"), 1).is_err());
    assert!(move_project(&projects, "child", Some("a2"), 1).is_err());
    assert!(move_project(&projects, "missing", Some("a2"), 1).is_err());
}

#[test]
fn creates_an_account_with_a_clean_url() {
    let input = NewAccount {
        kind: AccountKind::Taskies,
        name: " Work ".to_owned(),
        url: "https://tasks.example.com/ ".to_owned(),
        username: None,
        order: 0.0,
    };
    let account = input.create("a1".to_owned(), 5).expect("valid");
    assert_eq!(account.name, "Work");
    assert_eq!(account.url, "https://tasks.example.com");
    assert_eq!(account.username, "");
    assert_eq!(account.created_at, 5);
}

#[test]
fn account_urls_must_be_https_except_on_localhost() {
    let check = |url: &str| {
        NewAccount {
            kind: AccountKind::Taskies,
            name: "A".to_owned(),
            url: url.to_owned(),
            username: None,
            order: 0.0,
        }
        .create("a".to_owned(), 1)
        .is_ok()
    };
    assert!(check("http://localhost:3000"));
    assert!(check("http://127.0.0.1"));
    assert!(check("https://dav.example.com:8443/remote.php/dav"));
    assert!(!check("http://dav.example.com"));
    assert!(!check("ftp://dav.example.com"));
    assert!(!check("dav.example.com"));
    assert!(!check("https://"));
    assert!(!check("https://bad host"));
}

#[test]
fn server_accounts_need_a_user_name() {
    for kind in [
        AccountKind::Caldav,
        AccountKind::Webdav,
        AccountKind::Etesync,
    ] {
        let input = NewAccount {
            kind,
            name: "Nextcloud".to_owned(),
            url: "https://cloud.example.com/remote.php/dav".to_owned(),
            username: Some("  ".to_owned()),
            order: 0.0,
        };
        assert_eq!(
            input.create("a".to_owned(), 1),
            Err(DomainError::invalid("username", "must not be empty"))
        );
    }
}

#[test]
fn kinds_check_plaintext_records() {
    assert_eq!(Kind::parse("timeEntries"), Some(Kind::TimeEntries));
    assert!(
        Kind::ALL
            .iter()
            .all(|kind| Kind::parse(kind.as_str()) == Some(*kind))
    );
    assert!(
        Kind::Settings
            .check(&serde_json::json!({ "id": "settings" }))
            .is_ok()
    );
    assert!(Kind::Views.check(&serde_json::json!([])).is_err());
    let label = serde_json::json!({
        "id": "l1", "name": "two words", "color": "red", "order": 0.0, "createdAt": 1, "updatedAt": 1
    });
    assert!(Kind::Labels.check(&label).is_err());
}

#[test]
fn members_ignore_other_fields_of_a_row() {
    let row = serde_json::json!({
        "kind": "tasks", "id": "t1", "projectId": "work", "title": "Call", "labels": []
    });
    let member: Member = serde_json::from_value(row).expect("reads");
    assert_eq!(member.project_id.as_deref(), Some("work"));
}

#[test]
fn attachments_follow_their_task() {
    let records = [
        member(Kind::Attachments, "a1", None, Some("t1")),
        member(Kind::Attachments, "a2", None, Some("t2")),
        member(Kind::Attachments, "a3", None, Some("gone")),
    ];
    assert_eq!(
        accounts(&records, &members()),
        vec![Some("a1".to_owned()), None, None]
    );
}
