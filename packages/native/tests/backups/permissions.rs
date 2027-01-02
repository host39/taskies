use std::os::unix::fs::PermissionsExt;

#[test]
fn replacing_a_backup_keeps_the_file_private() {
    const NAME: &str = "taskies-backup-1234.zip";
    let directory = tempfile::tempdir().expect("backup directory");
    let path = directory.path().join(NAME);
    for contents in [b"first".as_slice(), b"second".as_slice()] {
        if path.exists() {
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644))
                .expect("set permissive mode");
        }
        crate::backups::files::write(directory.path(), NAME, contents).expect("write backup");
        assert_eq!(std::fs::read(&path).expect("contents"), contents);
        let mode = path.metadata().expect("metadata").permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    assert_eq!(
        std::fs::read_dir(directory.path())
            .expect("backups")
            .count(),
        1
    );
}
