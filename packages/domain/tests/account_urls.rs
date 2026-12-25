use taskies_domain::{AccountKind, sync::NewAccount};

#[test]
fn validates_and_normalizes_account_urls_as_web_addresses() {
    let create = |url: &str| {
        NewAccount {
            kind: AccountKind::Taskies,
            name: "Work".to_owned(),
            url: url.to_owned(),
            username: None,
            order: 0.0,
        }
        .create("a".to_owned(), 1)
    };
    assert_eq!(
        create("https://EXAMPLE.org:443/dav/").expect("valid").url,
        "https://example.org/dav"
    );
    assert!(create("http://[::1]:8080").is_ok());
    for address in [
        r"https://calendar.example.org\tasks",
        "https://user@example.org",
        "https://example.org:invalid",
        "https://example.org/#tasks",
        "https://example.org/?q=1",
    ] {
        assert!(create(address).is_err(), "{address}");
    }
}
