use serde_json::{Value, json};
use taskies_client::Profile;

#[test]
fn reads_saved_profiles_with_the_previous_vault_access_name() {
    let profile = json!({
        "server": "https://tasks.example.com",
        "token": "session",
        "memory": {
            "kid": "last-key",
            "epoch": 7,
            "verifier": "last-verifier",
            "access": "only_my_devices"
        }
    });
    let parsed: Profile =
        serde_json::from_str(&profile.to_string()).expect("read the saved profile");
    let mut expected = profile;
    expected["memory"]["access"] = Value::String("end_to_end".to_owned());
    assert_eq!(
        serde_json::to_value(parsed).expect("write the current profile"),
        expected
    );
}
