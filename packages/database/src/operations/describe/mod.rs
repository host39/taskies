//! Registry of application tables and what the `readonly` role may read from them.
//!
//! Register each table as domains are added so readonly grants stay in sync. `migrate` revokes
//! `SELECT` on every table, then grants it back only for tables listed here.

/// A column the readonly role must not read, with the reason (for example a secret or token).
#[derive(Clone, Copy, Debug)]
pub struct OmittedColumn {
    pub name: &'static str,
    pub reason: &'static str,
}

#[derive(Clone, Copy, Debug)]
pub struct TableDoc {
    pub name: &'static str,
    pub summary: &'static str,
    pub omitted_columns: &'static [OmittedColumn],
}

pub const SCHEMA_TABLES: &[TableDoc] = &[
    TableDoc {
        name: "records",
        summary: "Synced records of each user (docs/sync.md): kind, id, seq, and client time",
        omitted_columns: &[
            OmittedColumn {
                name: "data",
                reason: "the user's own tasks, notes, and settings",
            },
            OmittedColumn {
                name: "paired_receipt",
                reason: "private task recurrence history",
            },
            OmittedColumn {
                name: "paired_deletion",
                reason: "private deleted-task integration references",
            },
        ],
    },
    TableDoc {
        name: "list_members",
        summary: "Who each shared list is shared with (docs/sync.md): owner, list id, account, role",
        omitted_columns: &[OmittedColumn {
            name: "invited_as",
            reason: "the username or email address of an invited person",
        }],
    },
    TableDoc {
        name: "record_exits",
        summary: "Records an account can no longer reach through a shared list: kind, id, seq",
        omitted_columns: &[],
    },
    TableDoc {
        name: "backup_settings",
        summary: "Server backup schedule of each user (docs/backup.md) and the state of its runs",
        omitted_columns: &[],
    },
    TableDoc {
        name: "backups",
        summary: "Server backups of each user: when, size, record counts per kind, key id",
        omitted_columns: &[],
    },
];
