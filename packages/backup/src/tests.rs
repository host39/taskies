use std::path::PathBuf;

use jiff::civil::{date, time};
use serde_json::json;
use taskies_domain::{
    Attachment as Record, Due, Label, Project, Recurrence, ReminderMode, SavedFilter, Section,
    Task, TimeEntry, Timestamp, ViewOptions,
};

use crate::archive::{self, Entry};
use crate::export::{DATA_PATH, MANIFEST_PATH, data_json};
use crate::manifest::sha256;
use crate::{
    Attachment, BackupError, Data, ExportOptions, ImportOptions, Mode, Tally, ViewSetting, export,
    file_name, is_encrypted, open, plan, select,
};

/// 2026-12-04T09:30:00Z.
const NOW: Timestamp = 1_796_376_600_000;
const LATER: Timestamp = NOW + 60_000;

fn project(id: &str, name: &str, parent: Option<&str>) -> Project {
    Project {
        source_id: None,
        links: Vec::new(),
        id: id.to_owned(),
        name: name.to_owned(),
        parent_id: parent.map(str::to_owned),
        color: String::new(),
        inbox: false,
        defaults: None,
        account: None,
        order: 1.0,
        created_at: NOW,
        updated_at: NOW,
    }
}

fn task(id: &str, project: &str, title: &str) -> Task {
    Task {
        source_id: None,
        links: Vec::new(),
        id: id.to_owned(),
        project_id: project.to_owned(),
        section_id: None,
        parent_id: None,
        title: title.to_owned(),
        notes: String::new(),
        due: None,
        start: None,
        recurrence: None,
        priority: 4,
        labels: Vec::new(),
        reminders: Vec::new(),
        reminder_mode: ReminderMode::default(),
        estimate_minutes: None,
        completed_at: None,
        order: 1.0,
        created_at: NOW,
        updated_at: NOW,
    }
}

fn sample() -> Data {
    let mut inbox = project("inbox", "Inbox", None);
    inbox.inbox = true;
    inbox.order = 0.0;
    let mut home = project("home", "Home", None);
    home.color = "blue".to_owned();
    let garden = project("garden", "Garden", Some("home"));
    let work = project("work", "Work", None);

    let mut rent = task("rent", "home", "Pay rent");
    rent.due = Some(Due::day(date(2026, 12, 1)));
    rent.recurrence = Some(Recurrence::new("FREQ=MONTHLY", false).expect("rule"));
    rent.labels = vec!["money".to_owned()];
    rent.priority = 1;
    let mut call = task("call", "inbox", "Call the plumber");
    call.due = Some(Due::at(date(2026, 12, 5), time(9, 0, 0, 0)));
    call.notes = "Ask about the boiler.\nTwice.".to_owned();
    let mut seeds = task("seeds", "garden", "Buy seeds");
    seeds.section_id = Some("spring".to_owned());
    seeds.completed_at = Some(NOW);
    let mut tomatoes = task("tomatoes", "garden", "Tomatoes");
    tomatoes.parent_id = Some("seeds".to_owned());
    tomatoes.section_id = Some("spring".to_owned());
    let report = task("report", "work", "Write the report");

    let mut data = Data {
        projects: vec![inbox, home, garden, work],
        sections: vec![Section {
            source_id: None,
            id: "spring".to_owned(),
            project_id: "garden".to_owned(),
            name: "Spring".to_owned(),
            order: 1.0,
            created_at: NOW,
            updated_at: NOW,
        }],
        labels: vec![Label {
            id: "money".to_owned(),
            name: "money".to_owned(),
            color: "green".to_owned(),
            order: 1.0,
            created_at: NOW,
            updated_at: NOW,
            links: Vec::new(),
        }],
        tasks: vec![rent, call, seeds, tomatoes, report],
        filters: vec![SavedFilter {
            id: "urgent".to_owned(),
            name: "Urgent".to_owned(),
            query: "p1".to_owned(),
            color: String::new(),
            favorite: true,
            order: 1.0,
            options: ViewOptions::default(),
            created_at: NOW,
            updated_at: NOW,
        }],
        views: vec![ViewSetting {
            id: "project:home".to_owned(),
            order: 0.0,
            options: ViewOptions {
                show_completed: true,
                ..ViewOptions::default()
            },
        }],
        ..Data::default()
    };
    data.other.insert(
        "settings".to_owned(),
        vec![json!({ "id": "theme", "value": "dark", "updatedAt": NOW })],
    );
    data
}

fn photo() -> Attachment {
    Attachment {
        id: "photo-1".to_owned(),
        name: "Boiler.PNG".to_owned(),
        mime_type: "image/png".to_owned(),
        bytes: vec![0x89, b'P', b'N', b'G', 1, 2, 3, 4],
    }
}

fn options() -> ExportOptions {
    ExportOptions::new("0.0.0", NOW)
}

fn import(mode: Mode) -> ImportOptions {
    ImportOptions {
        mode,
        now: LATER,
        inbox: "inbox".to_owned(),
    }
}

/// A zip with the given files, for damaged-archive tests.
fn zip(files: &[(&str, &[u8])]) -> Vec<u8> {
    let entries: Vec<Entry<'_>> = files
        .iter()
        .map(|(path, bytes)| Entry {
            path: (*path).to_owned(),
            bytes,
            compress: true,
        })
        .collect();
    archive::write(&entries, jiff::Timestamp::UNIX_EPOCH).expect("zip")
}

fn manifest(bytes: &[u8]) -> serde_json::Value {
    let mut reader = archive::Reader::open(bytes).expect("zip");
    serde_json::from_slice(&reader.read(MANIFEST_PATH, 1 << 20).expect("manifest")).expect("json")
}

#[test]
fn round_trip_keeps_everything() {
    let data = sample();
    let bytes = export(&data, &[photo()], &options()).expect("exports");
    assert!(!is_encrypted(&bytes));
    let backup = open(&bytes, None).expect("opens");
    assert_eq!(backup.data, data);
    assert_eq!(backup.attachments, vec![photo()]);
    assert_eq!(backup.manifest.version, 1);
    assert_eq!(backup.manifest.counts["tasks"], 5);
    assert_eq!(backup.manifest.counts["settings"], 1);
    assert_eq!(
        backup.manifest.attachments[0].file.path,
        "attachments/photo-1.png"
    );
    assert_eq!(
        backup.manifest.created_at.to_string(),
        "2026-12-04T09:30:00Z"
    );
}

#[test]
fn encrypted_round_trip_keeps_everything() {
    let data = sample();
    let mut options = options();
    options.password = Some("correct horse".to_owned());
    options.work_factor = 10;
    let bytes = export(&data, &[photo()], &options).expect("exports");
    assert!(is_encrypted(&bytes));
    let backup = open(&bytes, Some("correct horse")).expect("opens");
    assert_eq!(backup.data, data);
    assert_eq!(backup.attachments, vec![photo()]);
}

#[test]
fn wrong_or_missing_password_is_a_clear_error() {
    let mut options = options();
    options.password = Some("correct horse".to_owned());
    options.work_factor = 10;
    let bytes = export(&sample(), &[], &options).expect("exports");
    assert_eq!(
        open(&bytes, Some("battery staple")),
        Err(BackupError::WrongPassword)
    );
    assert_eq!(open(&bytes, None), Err(BackupError::PasswordRequired));
    assert_eq!(open(&bytes, Some("")), Err(BackupError::PasswordRequired));
}

#[test]
fn data_json_is_readable() {
    let text = String::from_utf8(data_json(&sample()).expect("json")).expect("utf-8");
    assert!(text.contains("\n  \"projects\": [\n"), "pretty printed");
    assert!(
        text.contains("\"createdAt\": \"2026-12-04T09:30:00Z\""),
        "ISO 8601"
    );
    assert!(text.contains("\"completedAt\": null"));
    assert!(text.contains("\"projectId\": \"garden\""), "camelCase");
    assert!(text.contains("\"date\": \"2026-12-05\""));
    assert!(text.contains("\"settings\": ["), "unknown collections stay");
}

#[test]
fn file_names_show_the_date_and_encryption() {
    assert_eq!(
        file_name(date(2026, 11, 26), false),
        "taskies-backup-2026-11-26.zip"
    );
    assert_eq!(
        file_name(date(2026, 11, 26), true),
        "taskies-backup-2026-11-26.zip.age"
    );
}

#[test]
fn changed_data_fails_its_checksum() {
    let bytes = export(&sample(), &[], &options()).expect("exports");
    let manifest = serde_json::to_vec(&manifest(&bytes)).expect("json");
    let mut data = data_json(&sample()).expect("json");
    let at = data.iter().position(|byte| *byte == b'P').expect("a P");
    data[at] = b'Q';
    let damaged = zip(&[(MANIFEST_PATH, &manifest), (DATA_PATH, &data)]);
    assert_eq!(
        open(&damaged, None),
        Err(BackupError::Checksum(DATA_PATH.to_owned()))
    );
}

#[test]
fn changed_attachment_fails_its_checksum() {
    let bytes = export(&sample(), &[photo()], &options()).expect("exports");
    let manifest = serde_json::to_vec(&manifest(&bytes)).expect("json");
    let data = data_json(&sample()).expect("json");
    let damaged = zip(&[
        (MANIFEST_PATH, &manifest),
        (DATA_PATH, &data),
        ("attachments/photo-1.png", b"\x89PNG\x01\x02\x03\x05"),
    ]);
    assert_eq!(
        open(&damaged, None),
        Err(BackupError::Checksum("attachments/photo-1.png".to_owned()))
    );
}

#[test]
fn missing_files_are_reported() {
    let bytes = export(&sample(), &[photo()], &options()).expect("exports");
    let manifest = serde_json::to_vec(&manifest(&bytes)).expect("json");
    let data = data_json(&sample()).expect("json");
    assert_eq!(
        open(&zip(&[(MANIFEST_PATH, &manifest)]), None),
        Err(BackupError::Missing(DATA_PATH.to_owned()))
    );
    assert_eq!(
        open(
            &zip(&[(MANIFEST_PATH, &manifest), (DATA_PATH, &data)]),
            None
        ),
        Err(BackupError::Missing("attachments/photo-1.png".to_owned()))
    );
    assert_eq!(
        open(&zip(&[(DATA_PATH, &data)]), None),
        Err(BackupError::Missing(MANIFEST_PATH.to_owned()))
    );
}

#[test]
fn future_format_versions_are_rejected() {
    let bytes = export(&sample(), &[], &options()).expect("exports");
    let mut manifest = manifest(&bytes);
    manifest["version"] = json!(2);
    let manifest = serde_json::to_vec(&manifest).expect("json");
    let data = data_json(&sample()).expect("json");
    let error = open(
        &zip(&[(MANIFEST_PATH, &manifest), (DATA_PATH, &data)]),
        None,
    )
    .expect_err("too new");
    assert_eq!(
        error,
        BackupError::Version {
            found: 2,
            supported: 1
        }
    );
    assert!(error.to_string().contains("Update Taskies"));
}

#[test]
fn other_files_are_not_backups() {
    assert_eq!(open(b"hello", None), Err(BackupError::NotBackup));
    let other = zip(&[(MANIFEST_PATH, br#"{"format":"something-else","version":1}"#)]);
    assert_eq!(open(&other, None), Err(BackupError::NotBackup));
}

#[test]
fn wrong_json_shape_is_rejected() {
    let data = br#"{ "tasks": [{ "id": "a" }] }"#;
    let manifest = json!({
        "format": "taskies-backup",
        "version": 1,
        "app": "0.0.0",
        "createdAt": "2026-12-04T09:30:00Z",
        "counts": {},
        "data": { "path": "data.json", "size": data.len(), "sha256": sha256(data) },
    });
    let manifest = serde_json::to_vec(&manifest).expect("json");
    let error =
        open(&zip(&[(MANIFEST_PATH, &manifest), (DATA_PATH, data)]), None).expect_err("invalid");
    assert!(matches!(error, BackupError::Invalid(ref message) if message.contains("projectId")));
}

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/backup-v1.zip")
}

/// Writes the fixture of the current format version. Run with
/// `cargo test -p taskies-backup -- --ignored` when the format changes; only one version is read.
#[test]
#[ignore = "writes the checked-in fixture"]
fn write_fixture() {
    let bytes = export(&sample(), &[photo()], &options()).expect("exports");
    std::fs::write(fixture(), bytes).expect("writes");
}

#[test]
fn the_fixture_imports() {
    let bytes = std::fs::read(fixture()).expect("fixture");
    let backup = open(&bytes, None).expect("opens");
    assert_eq!(backup.manifest.version, 1);
    assert_eq!(backup.data, sample());
    assert_eq!(backup.attachments, vec![photo()]);
    let plan = plan(&backup.data, &Data::default(), &import(Mode::Replace));
    assert_eq!(plan.change.tasks.put.len(), 5);
    assert!(
        plan.report.warnings.is_empty(),
        "{:?}",
        plan.report.warnings
    );
}

#[test]
fn merge_keeps_the_newer_row() {
    let current = sample();
    let mut backup = sample();
    // Newer in the backup: taken.
    backup.tasks[0].title = "Pay the rent".to_owned();
    backup.tasks[0].updated_at = LATER;
    // Older in the backup: skipped.
    let mut ours = current.clone();
    ours.tasks[1].title = "Call the plumber today".to_owned();
    ours.tasks[1].updated_at = LATER;
    backup.tasks[1].title = "Call someone".to_owned();
    // Same time, different content: the current row stays.
    backup.tasks[2].title = "Buy more seeds".to_owned();
    // Only in the backup: added.
    backup.tasks.push(task("new", "work", "New task"));

    let plan = plan(&backup, &ours, &import(Mode::Merge));
    let titles: Vec<&str> = plan
        .change
        .tasks
        .put
        .iter()
        .map(|t| t.title.as_str())
        .collect();
    assert_eq!(titles, ["Pay the rent", "New task"]);
    assert!(plan.change.tasks.delete.is_empty());
    assert_eq!(
        plan.report.collections["tasks"],
        Tally {
            added: 1,
            updated: 1,
            skipped: 4,
            removed: 0
        }
    );
    assert_eq!(plan.report.collections["projects"].skipped, 4);
    assert!(plan.change.projects.is_empty());
}

#[test]
fn merge_into_the_same_data_changes_nothing() {
    let plan = plan(&sample(), &sample(), &import(Mode::Merge));
    assert_eq!(plan.change, crate::Change::default());
}

#[test]
fn replace_removes_what_the_backup_lacks() {
    let mut current = sample();
    current
        .tasks
        .push(task("extra", "work", "Not in the backup"));
    current.labels.clear();
    let plan = plan(&sample(), &current, &import(Mode::Replace));
    assert_eq!(plan.change.tasks.delete, ["extra"]);
    assert_eq!(plan.change.labels.put.len(), 1);
    assert_eq!(plan.report.collections["tasks"].removed, 1);
    assert_eq!(plan.report.collections["labels"].added, 1);
}

#[test]
fn replace_with_an_empty_backup_keeps_an_inbox() {
    let current = sample();
    let plan = plan(&Data::default(), &current, &import(Mode::Replace));
    assert_eq!(plan.change.projects.delete, ["home", "garden", "work"]);
    assert!(
        plan.change.projects.put.is_empty(),
        "the current Inbox stays as it is"
    );
    assert_eq!(plan.change.tasks.delete.len(), 5);
    assert_eq!(plan.change.other["settings"].delete, ["theme"]);

    let fresh = crate::plan(&Data::default(), &Data::default(), &import(Mode::Replace));
    assert_eq!(fresh.change.projects.put.len(), 1);
    assert!(fresh.change.projects.put[0].inbox);
    assert_eq!(fresh.change.projects.put[0].id, "inbox");
}

#[test]
fn merging_adopts_the_current_inbox() {
    let mut backup = sample();
    backup.projects[0].id = "their-inbox".to_owned();
    backup.tasks[1].project_id = "their-inbox".to_owned();
    backup.tasks[1].id = "their-call".to_owned();
    let plan = plan(&backup, &sample(), &import(Mode::Merge));
    assert!(
        plan.change.projects.is_empty(),
        "{:?}",
        plan.change.projects
    );
    assert_eq!(plan.change.tasks.put.len(), 1);
    assert_eq!(plan.change.tasks.put[0].project_id, "inbox");
}

#[test]
fn broken_references_are_repaired() {
    let mut backup = sample();
    backup.projects.retain(|project| project.id != "work");
    backup.labels.clear();
    backup.sections.clear();
    backup.tasks[4].parent_id = Some("gone".to_owned());
    backup.tasks[0].priority = 9;

    let plan = plan(&backup, &Data::default(), &import(Mode::Replace));
    let task = |id: &str| {
        plan.change
            .tasks
            .put
            .iter()
            .find(|task| task.id == id)
            .expect("task")
            .clone()
    };
    assert_eq!(task("report").project_id, "inbox", "missing project: Inbox");
    assert_eq!(task("report").parent_id, None, "missing parent: top level");
    assert!(task("rent").labels.is_empty(), "missing label: removed");
    assert_eq!(task("rent").priority, 4);
    assert_eq!(task("seeds").section_id, None, "missing section: none");
    assert_eq!(task("tomatoes").section_id, None);
    let warnings = plan.report.warnings.join(" ");
    assert!(warnings.contains("1 task pointed at a missing project and moved to the Inbox."));
    assert!(warnings.contains("2 tasks pointed at a missing section"));
    assert!(warnings.contains("1 task lost labels"));
    assert!(warnings.contains("1 subtask pointed at a missing parent"));
    assert!(warnings.contains("unknown priority"));
}

#[test]
fn cycles_and_duplicates_are_repaired() {
    let mut backup = sample();
    backup.projects[1].parent_id = Some("garden".to_owned());
    backup.tasks[2].parent_id = Some("tomatoes".to_owned());
    backup.tasks.push(task("call", "work", "Duplicate id"));
    let plan = plan(&backup, &Data::default(), &import(Mode::Replace));
    let home = plan
        .change
        .projects
        .put
        .iter()
        .find(|p| p.id == "home")
        .expect("home");
    let garden = plan
        .change
        .projects
        .put
        .iter()
        .find(|p| p.id == "garden")
        .expect("garden");
    assert!(home.parent_id.is_none() || garden.parent_id.is_none());
    assert_eq!(plan.change.tasks.put.len(), 5);
    let warnings = plan.report.warnings.join(" ");
    assert!(
        warnings.contains("1 row of tasks repeated an id"),
        "{warnings}"
    );
}

#[test]
fn selected_projects_bring_what_they_use() {
    let selected = select(&sample(), &["home".to_owned()]);
    let ids = |names: Vec<&str>| names.join(",");
    assert_eq!(
        ids(selected.projects.iter().map(|p| p.id.as_str()).collect()),
        "home,garden"
    );
    assert_eq!(
        ids(selected.tasks.iter().map(|t| t.id.as_str()).collect()),
        "rent,seeds,tomatoes"
    );
    assert_eq!(selected.sections.len(), 1);
    assert_eq!(selected.labels.len(), 1);
    assert_eq!(selected.views.len(), 1);
    assert!(selected.filters.is_empty());
    assert!(selected.other.is_empty());

    let mut options = options();
    options.projects = Some(vec!["work".to_owned()]);
    let backup = open(&export(&sample(), &[], &options).expect("exports"), None).expect("opens");
    assert_eq!(backup.data.tasks.len(), 1);
    assert_eq!(backup.manifest.projects, Some(vec!["work".to_owned()]));
}

/// The sample with time entries: a finished one with a pause and a note, and a running timer.
fn timed() -> Data {
    let mut data = sample();
    data.time_entries = vec![
        TimeEntry {
            id: "t1".to_owned(),
            task_id: "rent".to_owned(),
            started_at: NOW - 3_600_000,
            ended_at: Some(NOW - 1_800_000),
            paused_at: None,
            paused_ms: 300_000,
            note: "Bank, then post".to_owned(),
            created_at: NOW - 3_600_000,
            updated_at: NOW - 1_800_000,
        },
        TimeEntry {
            id: "t2".to_owned(),
            task_id: "report".to_owned(),
            started_at: NOW - 600_000,
            ended_at: None,
            paused_at: Some(NOW - 60_000),
            paused_ms: 0,
            note: String::new(),
            created_at: NOW - 600_000,
            updated_at: NOW - 60_000,
        },
    ];
    data
}

#[test]
fn time_entries_round_trip() {
    let data = timed();
    let bytes = export(&data, &[], &options()).expect("exports");
    let backup = open(&bytes, None).expect("opens");
    assert_eq!(backup.data.time_entries, data.time_entries);
    assert_eq!(backup.data, data);
    assert_eq!(backup.manifest.counts["timeEntries"], 2);
    let text = String::from_utf8(data_json(&data).expect("json")).expect("utf-8");
    assert!(text.contains("\"timeEntries\": ["), "camelCase collection");
    assert!(
        text.contains("\"startedAt\": \"2026-12-04T08:30:00Z\""),
        "ISO 8601"
    );
    assert!(text.contains("\"endedAt\": null"), "a running timer");

    // Replacing an empty store brings them back; merging the same data changes nothing.
    let plan = plan(&backup.data, &Data::default(), &import(Mode::Replace));
    assert_eq!(plan.change.time_entries.put.len(), 2);
    let again = crate::plan(&backup.data, &data, &import(Mode::Merge));
    assert!(again.change.time_entries.is_empty());
    assert_eq!(again.report.collections["timeEntries"].skipped, 2);
}

#[test]
fn selected_projects_bring_their_time_entries() {
    let selected = select(&timed(), &["home".to_owned()]);
    let ids: Vec<&str> = selected
        .time_entries
        .iter()
        .map(|entry| entry.id.as_str())
        .collect();
    assert_eq!(ids, ["t1"]);
}

/// The sample with attachment records: `photo-1` on `rent` (Home), `scan` on `report` (Work).
fn attached() -> Data {
    let mut data = sample();
    let record = |id: &str, task: &str, name: &str| Record {
        id: id.to_owned(),
        task_id: task.to_owned(),
        name: name.to_owned(),
        mime_type: "image/png".to_owned(),
        size: 8,
        sha256: sha256(&photo().bytes),
        created_at: NOW,
        updated_at: NOW,
    };
    data.attachments = vec![
        record("photo-1", "rent", "Boiler.PNG"),
        record("scan", "report", "Scan.png"),
    ];
    data
}

fn scan() -> Attachment {
    Attachment {
        id: "scan".to_owned(),
        name: "Scan.png".to_owned(),
        ..photo()
    }
}

#[test]
fn attachment_records_and_files_round_trip() {
    let data = attached();
    let bytes = export(&data, &[photo(), scan()], &options()).expect("exports");
    let backup = open(&bytes, None).expect("opens");
    assert_eq!(backup.data, data);
    assert_eq!(backup.attachments, vec![photo(), scan()]);
    assert_eq!(backup.manifest.counts["attachments"], 2);
    let paths: Vec<&str> = backup
        .manifest
        .attachments
        .iter()
        .map(|entry| entry.file.path.as_str())
        .collect();
    assert_eq!(paths, ["attachments/photo-1.png", "attachments/scan.png"]);
    let plan = plan(&backup.data, &Data::default(), &import(Mode::Replace));
    assert_eq!(plan.change.attachments.put.len(), 2);
}

#[test]
fn selected_projects_bring_their_attachments_and_files_only() {
    let selected = select(&attached(), &["home".to_owned()]);
    let ids: Vec<&str> = selected
        .attachments
        .iter()
        .map(|row| row.id.as_str())
        .collect();
    assert_eq!(ids, ["photo-1"]);
    let mut options = options();
    options.projects = Some(vec!["home".to_owned()]);
    let bytes = export(&attached(), &[photo(), scan()], &options).expect("exports");
    let backup = open(&bytes, None).expect("opens");
    assert_eq!(backup.attachments, vec![photo()]);
}

#[test]
fn attachments_of_missing_tasks_are_left_out() {
    let mut data = attached();
    data.tasks.retain(|task| task.id != "report");
    let plan = plan(&data, &Data::default(), &import(Mode::Replace));
    let ids: Vec<&str> = plan
        .change
        .attachments
        .put
        .iter()
        .map(|row| row.id.as_str())
        .collect();
    assert_eq!(ids, ["photo-1"]);
    assert!(
        plan.report.warnings.iter().any(|warning| warning
            == "1 attachment pointed at a missing task and stayed out of the import."),
        "{:?}",
        plan.report.warnings
    );
}

#[test]
fn attachments_can_be_left_out() {
    let mut options = options();
    options.attachments = false;
    let backup = open(
        &export(&sample(), &[photo()], &options).expect("exports"),
        None,
    )
    .expect("opens");
    assert!(backup.attachments.is_empty());
    assert!(backup.manifest.attachments.is_empty());
}

#[test]
fn unknown_collections_merge_by_id() {
    let mut backup = Data::default();
    backup.other.insert(
        "settings".to_owned(),
        vec![
            json!({ "id": "theme", "value": "light", "updatedAt": LATER }),
            json!({ "id": "week", "value": "monday", "updatedAt": NOW }),
        ],
    );
    let plan = plan(&backup, &sample(), &import(Mode::Merge));
    assert_eq!(plan.change.other["settings"].put.len(), 2);
    assert_eq!(plan.report.collections["settings"].updated, 1);
    assert_eq!(plan.report.collections["settings"].added, 1);
}

#[test]
fn backups_leave_out_device_only_data() {
    let mut data = sample();
    data.projects[1].account = Some("account-1".to_owned());
    for name in crate::data::DEVICE_ONLY {
        data.other.insert(
            name.to_owned(),
            vec![json!({ "id": "a1", "token": "secret" })],
        );
    }
    let bytes = export(&data, &[], &options()).expect("exports");
    let backup = open(&bytes, None).expect("opens");
    assert_eq!(backup.data, sample(), "no account, secret, outbox or meta");
    let text = String::from_utf8_lossy(&bytes);
    assert!(!text.contains("account-1"));
}

#[test]
fn portable_data_drops_device_only_collections() {
    let mut data = sample();
    data.other
        .insert("secrets".to_owned(), vec![json!({ "id": "a1" })]);
    assert!(!data.portable().other.contains_key("secrets"));
    assert!(data.portable().other.contains_key("settings"));
}

#[test]
fn a_restore_keeps_each_project_in_its_account() {
    let mut current = sample();
    current.projects[1].account = Some("here".to_owned());
    let mut backup = sample();
    backup.projects[1].account = Some("elsewhere".to_owned());
    backup.projects[2].account = Some("elsewhere".to_owned());
    let plan = plan(&backup, &current, &import(Mode::Replace));
    assert!(
        plan.change.projects.put.is_empty(),
        "no project moves between accounts: {:?}",
        plan.change.projects.put
    );
}

/// A backup file comes from anywhere (a download, another device), so a damaged or hostile
/// one must fail with an error, never a panic: seeded byte edits of a plain and an encrypted
/// export, so a failure repeats.
#[test]
fn damaged_files_fail_without_panicking() {
    let plain = export(&sample(), &[photo()], &options()).expect("exports");
    let mut locked = options();
    locked.password = Some("correct horse".to_owned());
    locked.work_factor = 10;
    let sealed = export(&sample(), &[photo()], &locked).expect("exports");
    let mut state: u64 = 3;
    let mut below = |bound: usize| {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        usize::try_from(state >> 33).unwrap_or(0) % bound.max(1)
    };
    for (original, password, rounds) in [(&plain, None, 400), (&sealed, Some("correct horse"), 40)]
    {
        for _ in 0..rounds {
            let mut bytes = original.clone();
            match below(4) {
                0 => bytes.truncate(below(bytes.len())),
                1 => {
                    for _ in 0..1 + below(8) {
                        let at = below(bytes.len());
                        bytes[at] ^= 1 << below(8);
                    }
                }
                2 => {
                    let at = below(bytes.len());
                    let end = (at + below(64)).min(bytes.len());
                    bytes.drain(at..end);
                }
                _ => {
                    let at = below(bytes.len());
                    let copy: Vec<u8> = bytes[at..(at + below(64)).min(bytes.len())].to_vec();
                    bytes.splice(at..at, copy);
                }
            }
            let _ = open(&bytes, password);
        }
    }
    assert!(open(&[], None).is_err());
    assert!(open(b"PK\x03\x04", None).is_err());
}
