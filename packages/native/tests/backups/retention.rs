use super::*;

const DEVICE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

#[test]
fn rotation_keeps_foreign_legacy_and_fuller_backups() {
    let directory = tempfile::tempdir().expect("storage");
    let folder = directory.path();
    let full = name(1, false, DEVICE);
    let expired = name(2, false, DEVICE);
    let small = format!("taskies-backup-3-{DEVICE}-{OTHER}.zip");
    let zero = name(4, false, DEVICE);
    let foreign = name(5, false, OTHER);
    let legacy = "taskies-backup-6.zip";
    for (name, bytes) in [
        (full.as_str(), b"full archive".as_slice()),
        (expired.as_str(), b"one".as_slice()),
        (small.as_str(), b"two".as_slice()),
        (foreign.as_str(), b"foreign".as_slice()),
        (legacy, b"legacy".as_slice()),
    ] {
        write(folder, name, bytes).unwrap();
    }
    fs::write(folder.join(&zero), []).unwrap();
    prune(folder, 1, DEVICE).unwrap();
    for kept in [&full, &small, &foreign] {
        assert!(folder.join(kept).is_file());
    }
    assert!(folder.join(legacy).is_file());
    assert!(!folder.join(&expired).exists());
    assert!(write(folder, &full, b"replacement").is_err());
    assert_eq!(read(folder, &full).unwrap(), b"full archive");
}
