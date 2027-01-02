use super::*;

/// Needs an unlocked Secret Service on the session bus (`packages/native/README.md`).
#[test]
#[ignore = "needs a Secret Service"]
fn keeps_a_key_until_it_is_removed() {
    let name = format!("https://tasks.example.com|test-{}", std::process::id());
    assert_eq!(load(&name).unwrap(), None);
    save(&name, "first").unwrap();
    save(&name, "second").unwrap();
    assert_eq!(load(&name).unwrap().as_deref(), Some("second"));
    remove(&name).unwrap();
    remove(&name).unwrap();
    assert_eq!(load(&name).unwrap(), None);
}
