//! Backup settings, schedules, and the snapshots a user keeps.

use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use jiff::Timestamp;
use jiff::civil::Time;
use jiff::tz::TimeZone;
use uuid::Uuid;

use crate::shared::errors::{DomainError, DomainResult};

/// Minutes in a day: [`Settings::minute`] is below it.
pub(super) const DAY_MINUTES: u16 = 24 * 60;

/// How often scheduled backups run.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Schedule {
    #[default]
    Off,
    Daily,
    Weekly,
}

impl Schedule {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Daily => "daily",
            Self::Weekly => "weekly",
        }
    }
}

impl FromStr for Schedule {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "off" => Ok(Self::Off),
            "daily" => Ok(Self::Daily),
            "weekly" => Ok(Self::Weekly),
            other => Err(other.to_owned()),
        }
    }
}

/// A user's backup settings.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Settings {
    pub schedule: Schedule,
    /// The time of day the backup runs, in minutes after midnight in `zone`.
    pub minute: u16,
    /// The day of a weekly backup: 0 is Monday, 6 is Sunday.
    pub weekday: u8,
    /// An IANA time zone name (`Europe/Berlin`).
    pub zone: String,
    /// How many backups to keep; the oldest go first.
    pub keep: u16,
}

impl Settings {
    /// Off, at 03:00 UTC on Mondays, keeping `keep` backups.
    pub fn default_with(keep: u16) -> Self {
        Self {
            schedule: Schedule::Off,
            minute: 3 * 60,
            weekday: 0,
            zone: "UTC".to_owned(),
            keep,
        }
    }

    /// Checks the settings against the operator's limit on how many backups to keep.
    pub fn check(&self, max_keep: u16) -> DomainResult<()> {
        if self.minute >= DAY_MINUTES {
            return Err(
                DomainError::validation("The time must be between 00:00 and 23:59.")
                    .with_field("minute"),
            );
        }
        if self.weekday > 6 {
            return Err(
                DomainError::validation("The weekday must be 0 (Monday) to 6 (Sunday).")
                    .with_field("weekday"),
            );
        }
        if TimeZone::get(&self.zone).is_err() {
            return Err(DomainError::validation(format!(
                "'{}' is not a known time zone.",
                self.zone
            ))
            .with_field("zone"));
        }
        if self.keep == 0 || self.keep > max_keep {
            return Err(
                DomainError::validation(format!("Keep between 1 and {max_keep} backups."))
                    .with_field("keep"),
            );
        }
        Ok(())
    }

    /// The first scheduled run strictly after `after` (Unix milliseconds), or `None` when the
    /// schedule is off. Runs missed while the server was down are not made up one by one: the
    /// caller asks for the next slot after the current time.
    pub fn next(&self, after: i64) -> Option<i64> {
        if self.schedule == Schedule::Off {
            return None;
        }
        let zone = TimeZone::get(&self.zone).ok()?;
        let after = Timestamp::from_millisecond(after).ok()?;
        let time = Time::new(
            i8::try_from(self.minute / 60).ok()?,
            i8::try_from(self.minute % 60).ok()?,
            0,
            0,
        )
        .ok()?;
        let mut day = after.to_zoned_datetime(zone.clone()).date();
        // A weekly slot is at most 7 days ahead; one more for the day already past.
        for _ in 0..9 {
            let weekly = self.schedule == Schedule::Weekly;
            let matches = !weekly
                || day.weekday().to_monday_zero_offset() == i8::try_from(self.weekday).ok()?;
            if matches {
                let slot = zone.to_timestamp(day.to_datetime(time)).ok()?;
                if slot > after {
                    return Some(slot.as_millisecond());
                }
            }
            day = day.tomorrow().ok()?;
        }
        None
    }
}

/// A user's settings with the state of their scheduled runs.
#[derive(Clone, Debug, PartialEq)]
pub struct State {
    pub settings: Settings,
    /// When the next scheduled backup runs (Unix milliseconds).
    pub next_at: Option<i64>,
    /// When the last scheduled or manual backup failed, cleared by the next success.
    pub failed_at: Option<i64>,
    /// Why it failed, for the settings page.
    pub error: Option<String>,
}

/// Why a backup was taken.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Trigger {
    /// "Back up now".
    Manual,
    Scheduled,
    /// Taken right before a restore, so the restore can be undone.
    Restore,
}

impl Trigger {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Scheduled => "scheduled",
            Self::Restore => "restore",
        }
    }
}

impl FromStr for Trigger {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "manual" => Ok(Self::Manual),
            "scheduled" => Ok(Self::Scheduled),
            "restore" => Ok(Self::Restore),
            other => Err(other.to_owned()),
        }
    }
}

impl fmt::Display for Trigger {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// One stored backup.
#[derive(Clone, Debug, PartialEq)]
pub struct Snapshot {
    pub id: Uuid,
    /// When it was taken (Unix milliseconds).
    pub created_at: i64,
    /// Bytes of the stored (encrypted) file.
    pub size: u64,
    /// Live records per kind (`tasks`, `projects`, `attachments`, ...), the same for encrypted
    /// accounts, whose records the server cannot read.
    pub counts: BTreeMap<String, u64>,
    /// The key id of the account's end-to-end encryption at the time, if it had one.
    pub kid: Option<String>,
    pub trigger: Trigger,
}

/// Operator limits (`docs/env.md`, "Backups").
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Limits {
    /// The most backups a user may keep.
    pub keep: u16,
    /// Attachment quota applied when restoring missing files.
    pub attachment_quota: u64,
    /// Bytes of backups one user may keep; the oldest are deleted past it, never the newest.
    pub storage: u64,
    /// Milliseconds between manual backups or between restores, tracked separately per user.
    pub interval: i64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            keep: 30,
            storage: 1024 * 1024 * 1024,
            attachment_quota: 1024 * 1024 * 1024,
            interval: 10 * 60 * 1000,
        }
    }
}

/// What the settings page shows: settings, schedule state, and the backups, newest first.
#[derive(Clone, Debug, PartialEq)]
pub struct Overview {
    pub state: State,
    pub snapshots: Vec<Snapshot>,
    pub limits: Limits,
}

/// What a restore would bring back, before it runs.
#[derive(Clone, Debug, PartialEq)]
pub struct Preview {
    pub snapshot: Snapshot,
    /// Live records per kind now, to compare with the snapshot's counts.
    pub current: BTreeMap<String, u64>,
    /// The account's encryption key id now.
    pub kid: Option<String>,
    /// True when the snapshot was taken with another encryption key than the account has now
    /// (the passphrase or key changed since): its records may not open on the devices.
    pub key_changed: bool,
}

/// The result of a restore.
#[derive(Clone, Debug, PartialEq)]
pub struct Restored {
    /// The backup of the state before the restore: restoring it undoes the restore.
    pub undo: Snapshot,
    /// Records written (changed or added) and deleted.
    pub written: u64,
    pub deleted: u64,
}
