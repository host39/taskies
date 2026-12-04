//! The JSON side of the format: ISO 8601 timestamps in `data.json`, and upgrades from older
//! format versions.

use jiff::Timestamp;
use serde_json::{Map, Value};

use crate::error::BackupError;

/// The format version this code writes.
pub const FORMAT_VERSION: u32 = 1;

/// Fields named `...At` hold timestamps: milliseconds in memory, ISO 8601 in `data.json`.
fn is_timestamp(key: &str) -> bool {
    key.len() > 2 && key.ends_with("At")
}

/// Each collection's rows, for rewriting fields in place.
fn rows(data: &mut Value) -> impl Iterator<Item = &mut Map<String, Value>> {
    data.as_object_mut()
        .into_iter()
        .flat_map(|collections| collections.values_mut())
        .filter_map(Value::as_array_mut)
        .flat_map(|rows| rows.iter_mut())
        .filter_map(Value::as_object_mut)
}

/// Rewrites millisecond timestamps as ISO 8601 strings (`2026-12-04T09:30:00.123Z`).
pub(crate) fn to_iso(data: &mut Value) {
    for row in rows(data) {
        for (key, value) in row.iter_mut() {
            if !is_timestamp(key) {
                continue;
            }
            if let Some(time) = value
                .as_i64()
                .and_then(|ms| Timestamp::from_millisecond(ms).ok())
            {
                *value = Value::String(time.to_string());
            }
        }
    }
}

/// Reads ISO 8601 timestamps back into milliseconds.
pub(crate) fn to_millis(data: &mut Value) -> Result<(), BackupError> {
    for row in rows(data) {
        for (key, value) in row.iter_mut() {
            if !is_timestamp(key) {
                continue;
            }
            if let Some(text) = value.as_str() {
                let time: Timestamp = text.parse().map_err(|_| {
                    BackupError::invalid(format!("{key}: {text} is not an ISO 8601 timestamp"))
                })?;
                *value = Value::from(time.as_millisecond());
            }
        }
    }
    Ok(())
}

/// One upgrade step: rewrites a manifest and `data.json` of version `n` into version `n + 1`.
type Step = fn(&mut Value, &mut Value) -> Result<(), BackupError>;

/// `STEPS[n - 1]` upgrades version `n` to `n + 1`. A format change adds its step here and bumps
/// `FORMAT_VERSION`, so every older backup still imports.
const STEPS: [Step; (FORMAT_VERSION - 1) as usize] = [];

/// Fails unless this code reads format `version`; returns the index of its first upgrade step.
pub(crate) fn check(version: u64) -> Result<usize, BackupError> {
    let unknown = BackupError::Version {
        found: version,
        supported: FORMAT_VERSION,
    };
    if version == 0 || version > u64::from(FORMAT_VERSION) {
        return Err(unknown);
    }
    usize::try_from(version - 1).map_err(|_| unknown)
}

/// Brings a manifest and `data.json` of format `version` up to `FORMAT_VERSION`.
pub(crate) fn upgrade(
    version: u64,
    manifest: &mut Value,
    data: &mut Value,
) -> Result<(), BackupError> {
    for step in &STEPS[check(version)?..] {
        step(manifest, data)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn timestamps_round_trip_through_iso() {
        let mut data = json!({
            "tasks": [{ "id": "a", "createdAt": 1_764_840_600_123_i64, "completedAt": null, "order": 1 }]
        });
        to_iso(&mut data);
        assert_eq!(data["tasks"][0]["createdAt"], "2025-12-04T09:30:00.123Z");
        assert_eq!(data["tasks"][0]["completedAt"], Value::Null);
        assert_eq!(data["tasks"][0]["order"], 1);
        to_millis(&mut data).expect("parses");
        assert_eq!(data["tasks"][0]["createdAt"], 1_764_840_600_123_i64);
    }

    #[test]
    fn bad_timestamp_is_rejected() {
        let mut data = json!({ "tasks": [{ "id": "a", "createdAt": "yesterday" }] });
        assert!(matches!(to_millis(&mut data), Err(BackupError::Invalid(_))));
    }

    #[test]
    fn only_known_versions_upgrade() {
        let (mut manifest, mut data) = (json!({}), json!({}));
        assert!(upgrade(1, &mut manifest, &mut data).is_ok());
        for version in [0, 2, 99] {
            assert_eq!(
                upgrade(version, &mut manifest, &mut data),
                Err(BackupError::Version {
                    found: version,
                    supported: FORMAT_VERSION
                })
            );
        }
    }
}
