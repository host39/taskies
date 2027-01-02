use super::*;

const DB: [(&str, &str); 5] = [
    ("DB_HOST", "localhost"),
    ("DB_PORT", "5432"),
    ("DB_NAME", "taskies"),
    ("DB_USER", "postgres"),
    ("DB_PASSWORD", "database-test-password"),
];

fn env(extra: &[(&str, &str)]) -> Env {
    DB.iter()
        .chain(extra)
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect()
}

#[test]
fn applies_defaults() {
    let config = AppConfig::parse(&env(&[("ENVIRONMENT", "local")])).expect("valid");
    assert_eq!(config.host, "127.0.0.1");
    assert_eq!(config.port, 3000);
    assert_eq!(config.log_level, LogLevel::Info);
    assert!(config.auto_migrate);
    assert!(config.cors_allowed_origins.is_empty());
    assert_eq!(config.record_quota, 256 * 1024 * 1024);
    assert_eq!(config.attachments, AttachmentConfig::default());
    assert_eq!(config.backups, BackupConfig::default());
    assert_eq!(config.android, AndroidConfig::default());
}

#[test]
fn rejects_unknown_names_in_taskies_namespaces() {
    let value = "secret-must-not-be-in-the-startup-error";
    let config = env(&[
        ("ENVIRONMENT", "local"),
        ("BACKUP_DIRR", value),
        ("RECORDS_QUOT_MB", ""),
        ("ATTACHMENTS_GRAC_HOURS", "24"),
        ("ASSISTANT_CONFG_FILE", "/mnt/settings.json"),
    ]);
    let error = AppConfig::parse(&config).expect_err("unknown Taskies variables");
    assert_eq!(
        error.fields,
        [
            "ASSISTANT_CONFG_FILE",
            "ATTACHMENTS_GRAC_HOURS",
            "BACKUP_DIRR",
            "RECORDS_QUOT_MB",
        ]
    );
    assert!(!error.to_string().contains(value));
}

#[test]
fn accepts_documented_settings_and_the_host_environment() {
    let config = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("BACKUP_DIR", "/data/backups"),
        ("ATTACHMENTS_DIR", "/data/attachments"),
        ("PATH", "/usr/bin"),
        ("ANDROID_HOME", "/opt/android"),
        ("AUTH_PUBLIC_URL", "http://localhost:3000"),
        ("S3_REGION", "us-east-1"),
    ]))
    .expect("documented and unrelated environment keys");
    assert_eq!(config.backups.dir, PathBuf::from("/data/backups"));
}

#[test]
fn parses_auto_migrate() {
    let parse = |value| {
        AppConfig::parse(&env(&[
            ("ENVIRONMENT", "production"),
            ("AUTO_MIGRATE", value),
        ]))
    };
    assert!(parse("true").expect("enabled").auto_migrate);
    assert!(!parse("false").expect("manual mode").auto_migrate);
    assert_eq!(
        parse("never").expect_err("invalid").fields,
        ["AUTO_MIGRATE"]
    );
}

#[test]
fn reads_android_settings() {
    let one = "14:6d:e9:83:c5:73:06:50:d8:ee:b9:95:2f:34:fc:64:16:a0:83:42:e6:1d:be:a8:8a:04:96:b2:3f:cf:44:e5";
    let two = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
    let config = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("ANDROID_PACKAGE", "org.example.tasks"),
        ("ANDROID_CERT_FINGERPRINTS", &format!("{one}, {two}")),
    ]))
    .expect("valid");
    assert_eq!(config.android.package, "org.example.tasks");
    assert_eq!(
        config.android.fingerprints,
        [one.to_ascii_uppercase(), two.to_owned()]
    );
}

#[test]
fn rejects_invalid_android_settings() {
    let error = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("ANDROID_PACKAGE", "taskies"),
        ("ANDROID_CERT_FINGERPRINTS", "14:6D:E9"),
    ]))
    .expect_err("invalid");
    let message = error.to_string();
    assert!(message.contains("ANDROID_PACKAGE"), "{message}");
    assert!(message.contains("ANDROID_CERT_FINGERPRINTS"), "{message}");
}

#[test]
fn validates_the_record_quota() {
    let parse = |size| {
        AppConfig::parse(&env(&[
            ("ENVIRONMENT", "local"),
            ("RECORDS_QUOTA_MB", size),
        ]))
    };
    assert_eq!(parse("512").unwrap().record_quota, 512 * 1024 * 1024);
    for size in ["0", "-1", "9223372036854775807"] {
        assert_eq!(parse(size).unwrap_err().fields, ["RECORDS_QUOTA_MB"]);
    }
}

#[test]
fn limits_what_an_account_asks_of_the_assistant() {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/config/assistant.json");
    let parse = |limit: &[(&str, &str)]| {
        let settings = [("ENVIRONMENT", "local"), ("ASSISTANT_CONFIG_FILE", file)];
        AppConfig::parse(&env(&[&settings, limit].concat()))
    };
    let requests = |config: AppConfig| config.assistant.expect("assistant").requests;
    assert_eq!(requests(parse(&[]).expect("default")), 240);
    let name = "ASSISTANT_REQUESTS_PER_HOUR";
    assert_eq!(requests(parse(&[(name, "12")]).expect("valid")), 12);
    for limit in ["0", "-1", "many"] {
        assert_eq!(parse(&[(name, limit)]).unwrap_err().fields, [name]);
    }
}

#[test]
fn reads_attachment_settings() {
    let config = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("ATTACHMENTS_DIR", "/var/lib/taskies"),
        ("ATTACHMENTS_QUOTA_MB", "50"),
        ("ATTACHMENTS_GRACE_HOURS", "2"),
    ]))
    .expect("valid");
    assert_eq!(
        config.attachments.storage,
        StorageConfig::Local(PathBuf::from("/var/lib/taskies"))
    );
    assert_eq!(config.attachments.quota, 50 * MIB);
    assert_eq!(config.attachments.grace, Duration::from_secs(7200));
    let error = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("ATTACHMENTS_QUOTA_MB", "0"),
        ("ATTACHMENTS_GRACE_HOURS", "-1"),
    ]))
    .expect_err("invalid");
    assert_eq!(
        error.fields,
        vec!["ATTACHMENTS_GRACE_HOURS", "ATTACHMENTS_QUOTA_MB"]
    );
}

#[test]
fn reads_s3_settings() {
    let config = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "production"),
        ("ATTACHMENTS_STORAGE", "s3"),
        ("ATTACHMENTS_DIR", "/ignored"),
        ("S3_REGION", "eu-central-1"),
        ("S3_BUCKET", "taskies-files"),
        ("S3_ACCESS_KEY_ID", "AKIDEXAMPLE"),
        ("S3_SECRET_ACCESS_KEY", "secret"),
    ]))
    .expect("valid");
    assert_eq!(
        config.attachments.storage,
        StorageConfig::S3(S3Config {
            endpoint: "https://s3.eu-central-1.amazonaws.com".to_owned(),
            region: "eu-central-1".to_owned(),
            bucket: "taskies-files".to_owned(),
            access_key_id: "AKIDEXAMPLE".to_owned(),
            secret_access_key: "secret".to_owned(),
            path_style: false,
        })
    );

    let minio = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("ATTACHMENTS_STORAGE", "s3"),
        ("S3_ENDPOINT", "http://localhost:9000"),
        ("S3_BUCKET", "taskies"),
        ("S3_ACCESS_KEY_ID", "minioadmin"),
        ("S3_SECRET_ACCESS_KEY", "minioadmin"),
        ("S3_PATH_STYLE", "true"),
    ]))
    .expect("valid");
    let StorageConfig::S3(minio) = minio.attachments.storage else {
        panic!("s3 expected");
    };
    assert_eq!(minio.endpoint, "http://localhost:9000");
    assert_eq!(minio.region, "us-east-1");
    assert!(minio.path_style);
}

#[test]
fn reports_missing_s3_settings() {
    let error = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("ATTACHMENTS_STORAGE", "s3"),
        ("S3_ENDPOINT", "minio:9000"),
        ("S3_PATH_STYLE", "yes"),
    ]))
    .expect_err("invalid");
    assert_eq!(
        error.fields,
        vec![
            "S3_ENDPOINT",
            "S3_BUCKET",
            "S3_ACCESS_KEY_ID",
            "S3_SECRET_ACCESS_KEY",
            "S3_PATH_STYLE"
        ]
    );
    let error = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("ATTACHMENTS_STORAGE", "ftp"),
    ]))
    .expect_err("invalid");
    assert_eq!(error.fields, vec!["ATTACHMENTS_STORAGE"]);
}

#[test]
fn reports_invalid_values() {
    let error = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "qa"),
        ("PORT", "http"),
        ("LOG_LEVEL", "loud"),
    ]))
    .expect_err("invalid");
    assert_eq!(error.fields, vec!["ENVIRONMENT", "PORT", "LOG_LEVEL"]);
}

#[test]
fn keeps_development_mail_in_local() {
    let dev = [("AUTH_SMTP_LOG", "true"), ("AUTH_SMTP_ALLOW_PLAIN", "true")];
    let mut vars = vec![("ENVIRONMENT", "local")];
    vars.extend(dev);
    assert!(AppConfig::parse(&env(&vars)).is_ok());
    let mut vars = vec![("ENVIRONMENT", "production")];
    vars.extend(dev);
    let error = AppConfig::parse(&env(&vars)).expect_err("invalid");
    assert_eq!(error.fields, vec!["AUTH_SMTP_LOG", "AUTH_SMTP_ALLOW_PLAIN"]);
    let off = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "production"),
        ("AUTH_SMTP_LOG", "false"),
    ]));
    assert!(off.is_ok());
}

#[test]
fn production_refuses_the_sample_opaque_setup() {
    let error = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "production"),
        ("AUTH_OPAQUE_KEY", SAMPLE_OPAQUE_SETUP),
    ]))
    .expect_err("sample setup");
    assert_eq!(error.fields, vec!["AUTH_OPAQUE_KEY"]);
    AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("AUTH_OPAQUE_KEY", SAMPLE_OPAQUE_SETUP),
    ]))
    .expect("local may use it");
}

#[test]
fn production_refuses_the_sample_encryption_key() {
    let error = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "production"),
        ("AUTH_ENCRYPTION_KEY", SAMPLE_ENCRYPTION_KEY),
    ]))
    .expect_err("sample key");
    assert_eq!(error.fields, vec!["AUTH_ENCRYPTION_KEY"]);
    AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("AUTH_ENCRYPTION_KEY", SAMPLE_ENCRYPTION_KEY),
    ]))
    .expect("local may use it");
}

#[test]
fn production_refuses_the_sample_setup_token_and_email_secret() {
    let sample = include_str!("../../.env.sample");
    for name in ["AUTH_SETUP_TOKEN", "AUTH_EMAIL_SECRET"] {
        let value = sample
            .lines()
            .find_map(|line| line.strip_prefix(name)?.strip_prefix('='))
            .expect("in the sample");
        let parse =
            |environment| AppConfig::parse(&env(&[("ENVIRONMENT", environment), (name, value)]));
        assert_eq!(parse("production").expect_err("sample").fields, vec![name]);
        parse("local").expect("local may use it");
    }
}

#[test]
fn confines_the_development_sample_to_local_loopback() {
    let sample = include_str!("../../.env.sample");
    let parse = |environment, host, public| {
        let values = sample
            .lines()
            .filter(|line| !line.starts_with('#'))
            .filter_map(|line| line.split_once('='))
            .chain([
                ("ENVIRONMENT", environment),
                ("HOST", host),
                ("AUTH_PUBLIC_URL", public),
            ])
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .collect();
        AppConfig::parse(&values)
    };
    let localhost = "http://localhost:3000";
    assert!(parse("local", "127.0.0.1", localhost).is_ok());
    assert!(parse("local", "::1", "http://[::1]:3000").is_ok());
    assert_eq!(
        parse("local", "localhost", localhost)
            .expect("local host")
            .host,
        "127.0.0.1"
    );
    for host in ["0.0.0.0", "::", "192.0.2.1", "taskies.example.com"] {
        assert_eq!(
            parse("local", host, localhost)
                .expect_err("outside listener")
                .fields,
            ["HOST"]
        );
    }
    assert_eq!(
        parse("local", "127.0.0.1", "https://taskies.example.com")
            .expect_err("public proxy address")
            .fields,
        ["AUTH_PUBLIC_URL"],
    );
    for environment in ["development", "staging", "production"] {
        let error =
            parse(environment, "127.0.0.1", localhost).expect_err("public sample credentials");
        for name in [
            "AUTH_SETUP_TOKEN",
            "AUTH_ENCRYPTION_KEY",
            "AUTH_OPAQUE_KEY",
            "AUTH_EMAIL_SECRET",
        ] {
            assert!(
                error.fields.iter().any(|field| field == name),
                "missing {name}: {error}"
            );
        }
    }
}

#[test]
fn production_refuses_the_sample_as_the_previous_opaque_setup() {
    let error = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "staging"),
        ("AUTH_OPAQUE_KEY_PREVIOUS", SAMPLE_OPAQUE_SETUP),
    ]))
    .expect_err("sample setup");
    assert_eq!(error.fields, vec!["AUTH_OPAQUE_KEY_PREVIOUS"]);
    AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("AUTH_OPAQUE_KEY_PREVIOUS", SAMPLE_OPAQUE_SETUP),
    ]))
    .expect("local may use it");
}

#[test]
fn production_refuses_the_padded_sample_opaque_setup() {
    let padded = format!(" {SAMPLE_OPAQUE_SETUP}= ");
    for name in ["AUTH_OPAQUE_KEY", "AUTH_OPAQUE_KEY_PREVIOUS"] {
        let error = AppConfig::parse(&env(&[
            ("ENVIRONMENT", "production"),
            (name, padded.as_str()),
        ]))
        .expect_err("padded sample setup");
        assert_eq!(error.fields, vec![name]);
    }
    assert!(!is_sample("another"));
}

#[test]
fn splits_cors_origins() {
    let config = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        (
            "CORS_ALLOWED_ORIGINS",
            "https://app.example.com, tauri://localhost,",
        ),
    ]))
    .expect("valid");
    assert_eq!(
        config.cors_allowed_origins,
        vec!["https://app.example.com", "tauri://localhost"]
    );
}

#[test]
fn refuses_cors_entries_that_are_not_origins() {
    for value in ["app.example.com", ".example.org", "https://ok.example, *"] {
        let error = AppConfig::parse(&env(&[
            ("ENVIRONMENT", "local"),
            ("CORS_ALLOWED_ORIGINS", value),
        ]))
        .expect_err("not origins");
        assert_eq!(error.fields, vec!["CORS_ALLOWED_ORIGINS"], "{value}");
    }
}

#[test]
fn reads_backup_settings() {
    let key = "AGE-SECRET-KEY-PQ-1";
    let bad = AppConfig::parse(&env(&[("ENVIRONMENT", "local"), ("BACKUP_KEY", key)]))
        .expect_err("not a key");
    assert_eq!(bad.fields, vec!["BACKUP_KEY"]);
    let limits = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("BACKUP_KEEP_MAX", "0"),
        ("BACKUP_STORAGE_MB", "0"),
        ("BACKUP_NOW_MINUTES", "100000"),
    ]))
    .expect_err("limits");
    assert_eq!(
        limits.fields,
        vec!["BACKUP_KEEP_MAX", "BACKUP_STORAGE_MB", "BACKUP_NOW_MINUTES"]
    );
    let config = AppConfig::parse(&env(&[
        ("ENVIRONMENT", "local"),
        ("BACKUP_DIR", "/var/backups/taskies"),
        ("BACKUP_KEEP_MAX", "10"),
        ("BACKUP_STORAGE_MB", "5"),
        ("BACKUP_NOW_MINUTES", "0"),
    ]))
    .expect("valid");
    assert_eq!(
        config.backups,
        BackupConfig {
            dir: PathBuf::from("/var/backups/taskies"),
            key: None,
            keep: 10,
            storage: 5 * MIB,
            interval: Duration::ZERO,
        }
    );
    assert_eq!(
        format!("{:?}", BackupKey("AGE-SECRET".to_owned())),
        "BackupKey([redacted])"
    );
}
