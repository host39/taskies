//! Records the Taskies API stores for each user: one JSON document per record of the web store,
//! the same shape `taskies-domain` serializes. See `docs/sync.md` ("Taskies API").

use std::fmt;
use std::str::FromStr;

use serde::Deserialize;
use serde_json::Value;
use taskies_crypto::{Envelope, Keyring, blob};
use taskies_domain::{attachment, sync};

/// Most changes one sync request may push.
pub const MAX_PUSH: usize = 500;
/// Most records one sync response pulls.
pub const PULL_LIMIT: usize = 1000;
/// Largest `data` of one record, in bytes of its JSON.
pub const MAX_DATA: usize = 256 * 1024;
/// Longest record id, in characters.
pub const MAX_ID: usize = 200;
/// Latest `updatedAt` a change may carry, in Unix milliseconds (the end of the year 9999). A
/// change from further ahead would win every conflict for good.
pub const MAX_TIME: i64 = 253_402_300_799_999;

/// The kind of a record: the store it lives in on the device.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum Kind {
    Projects,
    Sections,
    Labels,
    Tasks,
    Filters,
    Views,
    Settings,
    TimeEntries,
    Attachments,
    /// The sealed "off" of the account's last end-to-end encryption key (`docs/e2ee.md`): one
    /// record, never encrypted itself.
    Keyring,
}

impl Kind {
    pub const ALL: [Self; 10] = [
        Self::Projects,
        Self::Sections,
        Self::Labels,
        Self::Tasks,
        Self::Filters,
        Self::Views,
        Self::Settings,
        Self::TimeEntries,
        Self::Attachments,
        Self::Keyring,
    ];

    /// The wire and storage name (`timeEntries`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Projects => "projects",
            Self::Sections => "sections",
            Self::Labels => "labels",
            Self::Tasks => "tasks",
            Self::Filters => "filters",
            Self::Views => "views",
            Self::Settings => "settings",
            Self::TimeEntries => "timeEntries",
            Self::Attachments => "attachments",
            Self::Keyring => "keyring",
        }
    }

    /// The domain's kind, none for the keyring (which only the Taskies API keeps).
    fn domain(self) -> Option<sync::Kind> {
        sync::Kind::parse(self.as_str())
    }

    /// True for the kinds whose records hold the user's data, which E2EE encrypts.
    pub fn content(self) -> bool {
        self != Self::Keyring
    }

    /// Checks `data` against this kind with the domain's rules (`sync::Kind::check`). The keyring and envelopes (encrypted content, `docs/e2ee.md`) only
    /// get structural checks: the server cannot read an envelope.
    fn accepts(self, data: &Value) -> Result<(), String> {
        if self.content() && Envelope::claims(data) {
            return self.accepts_envelope(data);
        }
        let parsed = match self.domain() {
            Some(kind) => kind.check(data),
            None => Keyring::deserialize(data)
                .map_err(|error| error.to_string())
                .and_then(|keyring| keyring.check().map_err(|error| error.to_string())),
        };
        parsed.map_err(|reason| format!("The {} record is invalid: {reason}.", self.as_str()))
    }

    /// An encrypted record: a well-formed envelope, and for attachments an encrypted file size
    /// within the limit.
    fn accepts_envelope(self, data: &Value) -> Result<(), String> {
        let envelope = Envelope::parse(self.as_str(), data).map_err(|error| {
            format!(
                "The encrypted {} record is invalid: {error}.",
                self.as_str()
            )
        })?;
        match envelope.size {
            // An encrypted file has its header and tag around at least one byte.
            Some(size)
                if size <= blob::OVERHEAD || size > blob::sealed_size(attachment::MAX_SIZE) =>
            {
                Err(format!(
                    "The encrypted attachments record is invalid: the file must be 1 byte to {} MiB.",
                    attachment::MAX_SIZE / (1024 * 1024)
                ))
            }
            _ => Ok(()),
        }
    }
}

/// True when a record's data is encrypted (an envelope, `docs/e2ee.md`).
pub fn encrypted(data: &Value) -> bool {
    Envelope::claims(data)
}

/// The key id of an envelope (`kid`), if the data has one.
pub fn key_id(data: Option<&Value>) -> Option<&str> {
    data.and_then(|data| data.get("kid"))
        .and_then(Value::as_str)
}

/// True when a key or string anywhere in `value` holds U+0000.
fn has_nul(value: &Value) -> bool {
    match value {
        Value::String(text) => text.contains('\0'),
        Value::Array(items) => items.iter().any(has_nul),
        Value::Object(map) => map
            .iter()
            .any(|(key, item)| key.contains('\0') || has_nul(item)),
        Value::Null | Value::Bool(_) | Value::Number(_) => false,
    }
}

impl fmt::Display for Kind {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for Kind {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Self::ALL
            .into_iter()
            .find(|kind| kind.as_str() == value)
            .ok_or_else(|| value.to_owned())
    }
}

/// A change a device pushes: `data` is `None` for a deletion, `base` the `seq` the device last
/// saw (`None` for a record it never got from the server).
#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    pub kind: String,
    pub id: String,
    pub data: Option<Value>,
    pub updated_at: i64,
    pub base: Option<i64>,
}

impl Change {
    /// Validates the change and returns its kind, or a human-readable reason.
    pub fn check(&self) -> Result<Kind, String> {
        let kind = self
            .kind
            .parse::<Kind>()
            .map_err(|kind| format!("Unknown record kind '{kind}'."))?;
        let length = self.id.chars().count();
        if length == 0 || length > MAX_ID {
            return Err(format!("The id must be 1 to {MAX_ID} characters."));
        }
        if self.id.chars().any(char::is_control) {
            return Err("The id cannot contain control characters.".to_owned());
        }
        if !(0..=MAX_TIME).contains(&self.updated_at) {
            return Err("The updatedAt time must be a Unix time in milliseconds.".to_owned());
        }
        if self.base.is_some_and(|base| base < 0) {
            return Err("The base cannot be negative.".to_owned());
        }
        let Some(data) = &self.data else {
            return Ok(kind);
        };
        let size = serde_json::to_vec(data).map_or(usize::MAX, |bytes| bytes.len());
        if size > MAX_DATA {
            return Err(format!(
                "The record is larger than {} KiB.",
                MAX_DATA / 1024
            ));
        }
        // Postgres stores JSON as `jsonb`, which has no NUL character.
        if has_nul(data) {
            return Err("The record cannot contain the NUL character (U+0000).".to_owned());
        }
        kind.accepts(data)?;
        // An envelope has no readable id; the encryption binds it to `id` instead.
        if !(kind.content() && encrypted(data))
            && data.get("id").and_then(Value::as_str) != Some(self.id.as_str())
        {
            return Err("The record's data.id must equal its id.".to_owned());
        }
        Ok(kind)
    }
}

/// A stored record; `data` is `None` for a deletion (a tombstone).
#[derive(Clone, Debug, PartialEq)]
pub struct Record {
    pub kind: Kind,
    pub id: String,
    pub data: Option<Value>,
    pub seq: i64,
    pub updated_at: i64,
}

/// A change the server accepted, ready to store with a new `seq`.
#[derive(Clone, Debug, PartialEq)]
pub struct Write {
    pub kind: Kind,
    pub id: String,
    pub data: Option<Value>,
    pub updated_at: i64,
}

/// Whether a pushed change replaces the stored record.
#[derive(Clone, Debug, PartialEq)]
pub enum Verdict {
    Accept,
    /// Someone else wrote the record since the device saw it and the stored copy wins.
    Conflict,
}

/// The conflict rule: a change is accepted when the record does not exist or the device saw its
/// latest version (`base` equals the stored `seq`). Otherwise the later `updated_at` wins, and
/// on a tie the stored copy wins.
pub fn judge(change: &Change, stored: Option<&Record>) -> Verdict {
    match stored {
        None => Verdict::Accept,
        Some(record) if change.base == Some(record.seq) => Verdict::Accept,
        Some(record) if change.updated_at > record.updated_at => Verdict::Accept,
        Some(_) => Verdict::Conflict,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn change(kind: &str, id: &str, data: Option<Value>) -> Change {
        Change {
            kind: kind.to_owned(),
            id: id.to_owned(),
            data,
            updated_at: 10,
            base: None,
        }
    }

    fn stored(seq: i64, updated_at: i64) -> Record {
        Record {
            kind: Kind::Tasks,
            id: "t1".to_owned(),
            data: Some(json!({ "id": "t1" })),
            seq,
            updated_at,
        }
    }

    fn task(id: &str) -> Value {
        json!({ "id": id, "projectId": "inbox", "title": "Buy milk", "createdAt": 1, "updatedAt": 2 })
    }

    #[test]
    fn kinds_round_trip_their_names() {
        for kind in Kind::ALL {
            assert_eq!(kind.as_str().parse::<Kind>(), Ok(kind));
        }
        assert!("Tasks".parse::<Kind>().is_err());
        assert_eq!(Kind::TimeEntries.to_string(), "timeEntries");
    }

    #[test]
    fn accepts_a_valid_task() {
        assert_eq!(
            change("tasks", "t1", Some(task("t1"))).check(),
            Ok(Kind::Tasks)
        );
    }

    #[test]
    fn accepts_deletions_without_data() {
        assert_eq!(change("labels", "l1", None).check(), Ok(Kind::Labels));
    }

    #[test]
    fn rejects_unknown_kinds() {
        let error = change("notes", "n1", None).check().expect_err("unknown");
        assert_eq!(error, "Unknown record kind 'notes'.");
    }

    #[test]
    fn limits_the_id_length() {
        assert!(change("labels", "", None).check().is_err());
        assert!(change("labels", &"a".repeat(MAX_ID), None).check().is_ok());
        assert!(
            change("labels", &"a".repeat(MAX_ID + 1), None)
                .check()
                .is_err()
        );
        // Characters, not bytes.
        assert!(change("labels", &"é".repeat(MAX_ID), None).check().is_ok());
    }

    #[test]
    fn refuses_control_characters_in_ids() {
        for id in ["t\u{0}1", "t\n1", "t\u{7f}"] {
            let error = change("labels", id, None).check().expect_err("control");
            assert_eq!(error, "The id cannot contain control characters.");
        }
    }

    #[test]
    fn refuses_nul_anywhere_in_the_data() {
        let mut titled = task("t1");
        titled["title"] = json!("Buy\u{0}milk");
        let mut keyed = json!({ "id": "s" });
        keyed["a\u{0}"] = json!(1);
        let nested = json!({ "id": "s", "list": [{ "deep": ["\u{0}"] }] });
        for (kind, id, data) in [
            ("tasks", "t1", titled),
            ("settings", "s", keyed),
            ("settings", "s", nested),
        ] {
            let error = change(kind, id, Some(data)).check().expect_err("nul");
            assert_eq!(
                error,
                "The record cannot contain the NUL character (U+0000)."
            );
        }
        // Other control characters and escapes are fine in data.
        let mut tabbed = task("t1");
        tabbed["title"] = json!("Buy\tmilk\u{1}");
        assert!(change("tasks", "t1", Some(tabbed)).check().is_ok());
    }

    #[test]
    fn bounds_times_and_bases() {
        let at = |updated_at: i64, base: Option<i64>| Change {
            updated_at,
            base,
            ..change("labels", "l1", None)
        };
        assert!(at(0, Some(0)).check().is_ok());
        assert!(at(MAX_TIME, None).check().is_ok());
        assert!(at(-1, None).check().is_err());
        assert!(at(MAX_TIME + 1, None).check().is_err());
        assert!(at(i64::MAX, None).check().is_err());
        let error = at(1, Some(-1)).check().expect_err("negative base");
        assert_eq!(error, "The base cannot be negative.");
    }

    #[test]
    fn requires_data_id_to_match() {
        let error = change("tasks", "t1", Some(task("t2")))
            .check()
            .expect_err("mismatch");
        assert_eq!(error, "The record's data.id must equal its id.");
    }

    #[test]
    fn requires_the_domain_shape() {
        let error = change("tasks", "t1", Some(json!({ "id": "t1" })))
            .check()
            .expect_err("missing fields");
        assert!(error.starts_with("The tasks record is invalid:"), "{error}");
        assert!(
            change("projects", "p1", Some(json!({ "id": "p1", "name": 3 })))
                .check()
                .is_err()
        );
    }

    #[test]
    fn plaintext_records_pass_the_domain_rules() {
        let refused = |kind: &str, id: &str, data: Value| {
            change(kind, id, Some(data)).check().expect_err("refused")
        };
        let mut blank = task("t1");
        blank["title"] = json!("  ");
        assert_eq!(
            refused("tasks", "t1", blank),
            "The tasks record is invalid: title: must not be empty."
        );
        let mut loose = task("t1");
        loose["recurrence"] = json!({ "rule": "FREQ=WEEKLY" });
        assert_eq!(
            refused("tasks", "t1", loose),
            "The tasks record is invalid: recurrence: a recurring task needs a due date."
        );
        let mut own = task("t1");
        own["parentId"] = json!("t1");
        assert!(refused("tasks", "t1", own).contains("parentId"));
        let project =
            json!({ "id": "p1", "name": "Work", "color": "pink", "createdAt": 1, "updatedAt": 1 });
        assert!(refused("projects", "p1", project).contains("color"));
        let label = json!({ "id": "l1", "name": "two words", "createdAt": 1, "updatedAt": 1 });
        assert!(refused("labels", "l1", label).contains("name"));
        let section =
            json!({ "id": "s1", "projectId": "", "name": "Doing", "createdAt": 1, "updatedAt": 1 });
        assert!(refused("sections", "s1", section).contains("projectId"));
        let filter = json!({ "id": "f1", "name": "Mine", "query": "today &", "createdAt": 1, "updatedAt": 1 });
        assert!(refused("filters", "f1", filter).contains("query"));
        let entry = json!({ "id": "e1", "taskId": "t1", "startedAt": 5, "endedAt": 4, "createdAt": 1, "updatedAt": 1 });
        assert!(refused("timeEntries", "e1", entry).contains("endedAt"));
    }

    #[test]
    fn checks_task_and_project_links() {
        let link = json!({"app": "habits", "server": "https://habits.example", "id": "h1"});
        let invalid = [
            json!({"app": "habits", "server": "https://habits.example", "id": "h1"}),
            json!([link, link]),
            json!([{"app": "other", "server": "https://habits.example", "id": "h1"}]),
            json!([{"app": "habits", "server": "https://habits.example/", "id": "h1"}]),
            json!([{"app": "habits", "server": "http://habits.example", "id": "h1"}]),
            json!([{"app": "habits", "server": "https://host@habits.example", "id": "h1"}]),
            json!([{"app": "habits", "server": "https://habits.example?q=1", "id": "h1"}]),
            json!([{"app": "habits", "server": "https://habits.example#fragment", "id": "h1"}]),
            json!([{"app": "habits", "server": "https://habits.example", "id": "  "}]),
            json!([{"app": "habits", "server": "https://habits.example", "id": "h\n1"}]),
            json!([{"app": "habits", "server": "https://habits.example", "id": "a".repeat(201)}]),
            json!([{"app": "habits", "server": "https://habits.example", "id": "h1", "extra": true}]),
            Value::Array(
                (0..33)
                    .map(|index| {
                        json!({"app": "habits", "server": "https://habits.example", "id": index.to_string()})
                    })
                    .collect(),
            ),
        ];
        for (kind, mut data) in [
            (Kind::Tasks, task("t1")),
            (
                Kind::Projects,
                json!({"id": "p1", "name": "Work", "createdAt": 1, "updatedAt": 2}),
            ),
        ] {
            let id = data["id"].as_str().expect("record id").to_owned();
            data["links"] = json!([link]);
            assert_eq!(
                change(kind.as_str(), &id, Some(data.clone())).check(),
                Ok(kind)
            );
            for links in &invalid {
                data["links"] = links.clone();
                assert!(
                    change(kind.as_str(), &id, Some(data.clone()))
                        .check()
                        .is_err(),
                    "{kind} accepted invalid links: {links}"
                );
            }
        }
    }

    #[test]
    fn attachments_pass_the_domain_check() {
        let data = |name: &str, size: u64| {
            json!({
                "id": "a1", "taskId": "t1", "name": name, "mimeType": "image/png", "size": size,
                "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                "createdAt": 1, "updatedAt": 2
            })
        };
        assert_eq!(
            change("attachments", "a1", Some(data("a.png", 3))).check(),
            Ok(Kind::Attachments)
        );
        let error = change("attachments", "a1", Some(data("../a.png", 3)))
            .check()
            .expect_err("path");
        assert!(
            error.starts_with("The attachments record is invalid: name"),
            "{error}"
        );
        assert!(
            change("attachments", "a1", Some(data("a.png", 26 * 1024 * 1024)))
                .check()
                .is_err()
        );
    }

    #[test]
    fn views_and_settings_must_be_objects() {
        let view = json!({ "id": "today", "layout": "list" });
        assert_eq!(
            change("views", "today", Some(view)).check(),
            Ok(Kind::Views)
        );
        assert!(change("settings", "s", Some(json!(["s"]))).check().is_err());
    }

    #[test]
    fn limits_the_data_size() {
        let notes = "x".repeat(MAX_DATA);
        let data = json!({ "id": "s", "notes": notes });
        let error = change("settings", "s", Some(data))
            .check()
            .expect_err("too large");
        assert_eq!(error, "The record is larger than 256 KiB.");
    }

    #[test]
    fn keyrings_get_structural_checks() {
        use crate::testing::e2ee::keyring;
        assert_eq!(
            change("keyring", "keyring", Some(keyring(1))).check(),
            Ok(Kind::Keyring)
        );
        let mut short = keyring(1);
        short["kid"] = json!("short");
        let error = change("keyring", "keyring", Some(short))
            .check()
            .expect_err("short kid");
        assert!(
            error.starts_with("The keyring record is invalid:"),
            "{error}"
        );
        let mut unsealed = keyring(1);
        unsealed["seal"] = json!(null);
        assert!(
            change("keyring", "keyring", Some(unsealed))
                .check()
                .is_err()
        );
        let mut extra = keyring(1);
        extra["enabled"] = json!(true);
        assert!(change("keyring", "keyring", Some(extra)).check().is_err());
        let mut other = keyring(1);
        other["id"] = json!("other");
        assert!(change("keyring", "other", Some(other)).check().is_err());
        assert!(!Kind::Keyring.content());
    }

    #[test]
    fn envelopes_skip_the_domain_checks() {
        use crate::testing::e2ee::envelope;
        let sealed = envelope("tasks", "t1", &task("t1"), None);
        assert_eq!(
            change("tasks", "t1", Some(sealed.clone())).check(),
            Ok(Kind::Tasks)
        );
        assert!(encrypted(&sealed));
        assert!(!encrypted(&task("t1")));
        let mut leaky = sealed.clone();
        leaky["title"] = json!("Buy milk");
        let error = change("tasks", "t1", Some(leaky))
            .check()
            .expect_err("extra field");
        assert!(
            error.starts_with("The encrypted tasks record is invalid:"),
            "{error}"
        );
        let mut broken = sealed;
        broken["nonce"] = json!("short");
        assert!(change("tasks", "t1", Some(broken)).check().is_err());
    }

    #[test]
    fn encrypted_attachments_carry_the_file_size() {
        use crate::testing::e2ee::envelope;
        let meta = json!({ "id": "a1" });
        let max = blob::sealed_size(attachment::MAX_SIZE);
        let ok = envelope("attachments", "a1", &meta, Some(max));
        assert_eq!(
            change("attachments", "a1", Some(ok)).check(),
            Ok(Kind::Attachments)
        );
        let large = envelope("attachments", "a1", &meta, Some(max + 1));
        assert!(change("attachments", "a1", Some(large)).check().is_err());
        let empty = envelope("attachments", "a1", &meta, Some(0));
        assert!(change("attachments", "a1", Some(empty)).check().is_err());
        let header = envelope("attachments", "a1", &meta, Some(blob::OVERHEAD));
        assert!(change("attachments", "a1", Some(header)).check().is_err());
        let one = envelope("attachments", "a1", &meta, Some(blob::OVERHEAD + 1));
        assert!(change("attachments", "a1", Some(one)).check().is_ok());
        let missing = envelope("attachments", "a1", &meta, None);
        assert!(change("attachments", "a1", Some(missing)).check().is_err());
    }

    #[test]
    fn new_records_are_accepted() {
        assert_eq!(judge(&change("tasks", "t1", None), None), Verdict::Accept);
    }

    #[test]
    fn a_matching_base_is_accepted_even_when_older() {
        let pushed = Change {
            base: Some(41),
            updated_at: 1,
            ..change("tasks", "t1", None)
        };
        assert_eq!(judge(&pushed, Some(&stored(41, 99))), Verdict::Accept);
    }

    #[test]
    fn a_stale_base_falls_back_to_the_later_update() {
        let newer = Change {
            base: Some(40),
            updated_at: 100,
            ..change("tasks", "t1", None)
        };
        assert_eq!(judge(&newer, Some(&stored(41, 99))), Verdict::Accept);
        let older = Change {
            updated_at: 98,
            ..newer.clone()
        };
        assert_eq!(judge(&older, Some(&stored(41, 99))), Verdict::Conflict);
    }

    #[test]
    fn ties_keep_the_server_copy() {
        let tie = Change {
            base: None,
            updated_at: 99,
            ..change("tasks", "t1", None)
        };
        assert_eq!(judge(&tie, Some(&stored(41, 99))), Verdict::Conflict);
    }
}
