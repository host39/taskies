use super::*;

const SUM: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

fn input(name: &str, mime_type: &str, size: u64) -> NewAttachment {
    NewAttachment {
        task_id: "t1".to_owned(),
        name: name.to_owned(),
        mime_type: mime_type.to_owned(),
        size,
        sha256: SUM.to_uppercase(),
    }
}

fn create(input: NewAttachment) -> Result<Attachment, DomainError> {
    input.create("a1".to_owned(), 10)
}

#[test]
fn creates_a_clean_record() {
    let attachment = create(input("Boiler.PNG", "Image/PNG; charset=x", 8)).expect("valid");
    assert_eq!(
        attachment,
        Attachment {
            id: "a1".to_owned(),
            task_id: "t1".to_owned(),
            name: "Boiler.PNG".to_owned(),
            mime_type: "image/png".to_owned(),
            size: 8,
            sha256: SUM.to_owned(),
            created_at: 10,
            updated_at: 10,
        }
    );
    assert_eq!(check(&attachment), Ok(()));
}

#[test]
fn limits_the_size() {
    assert_eq!(MAX_SIZE, 25 * 1024 * 1024);
    assert!(create(input("a.txt", "text/plain", MAX_SIZE)).is_ok());
    let error = create(input("a.txt", "text/plain", MAX_SIZE + 1)).expect_err("too large");
    assert_eq!(
        error,
        DomainError::invalid("size", "the file is larger than 25 MiB")
    );
    let error = create(input("a.txt", "text/plain", 0)).expect_err("empty");
    assert_eq!(error, DomainError::invalid("size", "the file is empty"));
}

#[test]
fn needs_a_task() {
    let mut new = input("a.txt", "", 1);
    new.task_id = " ".to_owned();
    assert!(create(new).is_err());
}

#[test]
fn strips_folders_and_control_characters_from_names() {
    assert_eq!(clean_name("../../etc/passwd"), Ok("passwd".to_owned()));
    assert_eq!(
        clean_name("C:\\Users\\me\\scan.pdf"),
        Ok("scan.pdf".to_owned())
    );
    assert_eq!(
        clean_name(" re\u{0}port\n.txt "),
        Ok("report.txt".to_owned())
    );
    assert!(clean_name("").is_err());
    assert!(clean_name("folder/").is_err());
    assert!(clean_name("..").is_err());
}

#[test]
fn shortens_long_names_keeping_the_extension() {
    let long = format!("{}.jpeg", "x".repeat(400));
    let name = clean_name(&long).expect("valid");
    assert_eq!(name.chars().count(), MAX_NAME);
    assert!(name.ends_with("x.jpeg"));
    let plain = clean_name(&"é".repeat(300)).expect("valid");
    assert_eq!(plain.chars().count(), MAX_NAME);
}

#[test]
fn cleans_mime_types() {
    assert_eq!(clean_mime("text/HTML; charset=utf-8"), "text/html");
    assert_eq!(clean_mime(""), UNKNOWN_MIME);
    assert_eq!(clean_mime("not a type"), UNKNOWN_MIME);
    assert_eq!(clean_mime("text/html\r\nX-Evil: 1"), UNKNOWN_MIME);
    assert_eq!(clean_mime("image/svg+xml"), "image/svg+xml");
    assert_eq!(clean_mime(&format!("a/{}", "b".repeat(200))), UNKNOWN_MIME);
}

#[test]
fn checks_synced_records() {
    let valid = create(input("a.png", "image/png", 3)).expect("valid");
    let broken = |change: fn(&mut Attachment)| {
        let mut attachment = valid.clone();
        change(&mut attachment);
        check(&attachment).expect_err("invalid")
    };
    assert_eq!(
        broken(|a| a.name = "../a.png".to_owned())
            .to_string()
            .split(':')
            .next(),
        Some("name")
    );
    assert!(
        broken(|a| a.mime_type = "Image/PNG".to_owned())
            .to_string()
            .starts_with("mimeType")
    );
    assert!(
        broken(|a| a.sha256 = "abc".to_owned())
            .to_string()
            .starts_with("sha256")
    );
    assert!(
        broken(|a| a.sha256 = SUM.to_uppercase())
            .to_string()
            .starts_with("sha256")
    );
    assert!(
        broken(|a| a.size = MAX_SIZE + 1)
            .to_string()
            .starts_with("size")
    );
    assert!(
        broken(|a| a.id = String::new())
            .to_string()
            .starts_with("id")
    );
}

#[test]
fn previews_raster_images_only() {
    assert!(is_previewable("image/png"));
    assert!(is_previewable("image/jpeg"));
    assert!(!is_previewable("image/svg+xml"));
    assert!(!is_previewable("text/html"));
}

#[test]
fn finds_the_attachments_of_tasks() {
    let mut other = create(input("b.png", "image/png", 3)).expect("valid");
    other.id = "a2".to_owned();
    other.task_id = "t2".to_owned();
    let all = vec![
        create(input("a.png", "image/png", 3)).expect("valid"),
        other,
    ];
    assert_eq!(owned(&all, &["t2".to_owned()]), vec!["a2"]);
}
