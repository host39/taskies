use std::process::Command;

#[test]
fn refuses_remote_use_of_the_local_sample_before_opening_a_database() {
    let sample = include_str!("../.env.sample");
    let env = sample
        .lines()
        .filter(|line| !line.starts_with('#'))
        .filter_map(|line| line.split_once('='))
        .collect::<Vec<_>>();

    for (environment, host, public, field) in [
        (
            "development",
            "127.0.0.1",
            "http://localhost:3000",
            "AUTH_SETUP_TOKEN",
        ),
        (
            "staging",
            "127.0.0.1",
            "http://localhost:3000",
            "AUTH_SETUP_TOKEN",
        ),
        (
            "production",
            "127.0.0.1",
            "http://localhost:3000",
            "AUTH_SETUP_TOKEN",
        ),
        ("local", "0.0.0.0", "http://localhost:3000", "HOST"),
        ("local", "::", "http://localhost:3000", "HOST"),
        (
            "local",
            "127.0.0.1",
            "https://taskies.example.com",
            "AUTH_PUBLIC_URL",
        ),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_server"))
            .env_clear()
            .envs(env.iter().copied())
            .env("ENVIRONMENT", environment)
            .env("HOST", host)
            .env("AUTH_PUBLIC_URL", public)
            // Keep the startup test independent of any database on this computer.
            .env("DB_PORT", "1")
            .output()
            .expect("start server");
        assert!(!output.status.success(), "{environment} {host} {public}");
        let message = String::from_utf8_lossy(&output.stderr);
        assert!(message.contains("api.config.env.invalid"), "{message}");
        assert!(message.contains(field), "{message}");
    }
}

#[test]
fn assistant_config_fails_with_a_safe_reason() {
    let sample = include_str!("../.env.sample");
    let env = sample
        .lines()
        .filter(|line| !line.starts_with('#'))
        .filter_map(|line| line.split_once('='))
        .collect::<Vec<_>>();
    let path =
        std::env::temp_dir().join(format!("taskies-assistant-{}.json", uuid::Uuid::new_v4()));
    let reason = |contents: Option<&str>, expected: &str| {
        if let Some(contents) = contents {
            std::fs::write(&path, contents).expect("write fixture");
        }
        let output = Command::new(env!("CARGO_BIN_EXE_server"))
            .env_clear()
            .envs(env.iter().copied())
            .env("ASSISTANT_CONFIG_FILE", &path)
            .env("DB_PORT", "1")
            .output()
            .expect("start server");
        if contents.is_some() {
            std::fs::remove_file(&path).expect("remove fixture");
        }
        assert!(!output.status.success());
        let message = String::from_utf8_lossy(&output.stderr);
        assert!(message.contains(expected), "{message}");
        assert!(!message.contains("private-fixture-string"), "{message}");
    };

    reason(None, "ASSISTANT_CONFIG_FILE: file does not exist");
    reason(
        Some("{ \"apiKey\": \"private-fixture-string\""),
        "incomplete or malformed JSON",
    );
    reason(
        Some(
            r#"{"version":1,"kind":"compatible","name":"Team","model":"test","apiKey":"private-fixture-string","baseUrl":"https://example.test/?credential=private-fixture-string"}"#,
        ),
        "invalid baseUrl",
    );
    reason(
        Some(
            r#"{"version":1,"kind":"compatible","name":"Team","model":"","apiKey":"private-fixture-string"}"#,
        ),
        "invalid model",
    );
}
