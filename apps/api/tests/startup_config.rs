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
