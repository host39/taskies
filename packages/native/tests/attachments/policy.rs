use crate::attachment_policy::{external_image, safe_name};

#[test]
fn rejects_names_that_hide_the_file_type() {
    for name in [
        "notes  .png",
        "notes\u{202e}.png",
        "notes\u{00a0}.png",
        "../notes.png",
    ] {
        assert!(!safe_name(name), "{name:?}");
    }
    assert!(safe_name("Field Photo.png"));
    assert!(safe_name("お知らせ.png"));
}

#[test]
fn requires_a_matching_raster_name_type_and_header() {
    let png = b"\x89PNG\r\n\x1a\n";
    assert!(external_image("Photo.PNG", "image/png", png));
    assert!(external_image("Photo.jpeg", "image/jpeg", b"\xff\xd8\xff"));
    assert!(external_image("Photo.gif", "image/gif", b"GIF89a"));
    assert!(external_image("Photo.webp", "image/webp", b"RIFFabcdWEBP"));
    assert!(!external_image("Photo.png", "image/png", b"plain data"));
    assert!(!external_image("Photo.png", "image/svg+xml", png));
    assert!(!external_image("Notes.desktop", "image/png", png));
    assert!(!external_image("Report.pdf", "application/pdf", b"%PDF-"));
}
