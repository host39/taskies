use taskies_caldav::dav::join;

#[test]
fn rejects_calendar_addresses_outside_the_accounts_origin() {
    let base = "https://calendar.example.org/dav/";
    for address in [
        "https://another.example.org/tasks/",
        "http://calendar.example.org/tasks/",
        "https://calendar.example.org:8443/tasks/",
        "//another.example.org/tasks/",
        "https://user@calendar.example.org/tasks/",
        r"calendar\tasks",
    ] {
        assert!(join(base, address).is_err(), "{address}");
    }
}
