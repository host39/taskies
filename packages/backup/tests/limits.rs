use std::io::{Cursor, Read, Write};

use serde_json::{Value, json};
use taskies_backup::{BackupError, open};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

/// The checked-in archive supplies a real manifest. No large files are allocated.
fn manifest_only(edit: impl FnOnce(&mut Value)) -> Vec<u8> {
    let mut fixture =
        ZipArchive::new(Cursor::new(include_bytes!("fixtures/backup-v1.zip"))).expect("fixture");
    let mut bytes = Vec::new();
    fixture
        .by_name("manifest.json")
        .expect("manifest")
        .read_to_end(&mut bytes)
        .expect("read");
    let mut manifest: Value = serde_json::from_slice(&bytes).expect("json");
    edit(&mut manifest);
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    archive
        .start_file("manifest.json", SimpleFileOptions::default())
        .expect("manifest");
    archive
        .write_all(&serde_json::to_vec(&manifest).expect("json"))
        .expect("write");
    archive.finish().expect("finish").into_inner()
}

#[test]
fn oversized_entries_are_refused_before_reading_data() {
    let data = manifest_only(|manifest| manifest["data"]["size"] = json!(u64::MAX));
    let file = manifest_only(|manifest| manifest["attachments"][0]["size"] = json!(u64::MAX));
    let total = manifest_only(|manifest| {
        let mut attachment = manifest["attachments"][0].clone();
        attachment["size"] = json!(25 * 1024 * 1024);
        manifest["attachments"] = Value::Array(vec![attachment; 52]);
    });
    for archive in [data, file, total] {
        assert!(matches!(open(&archive, None), Err(BackupError::Invalid(_))));
    }
}
