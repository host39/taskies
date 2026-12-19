//! API configuration parsed from environment variables. See `docs/env.md`. The `AUTH_*`
//! variables are rsauth's, parsed by `rsauth::AuthConfig` and, for mail, `rsauth::smtp::SmtpConfig`
//! in the composition root; this file only keeps rsauth's development mail switches in `local`.

use std::path::PathBuf;
use std::time::Duration;

use taskies_core::{Environment, LogLevel};
use taskies_database::{DbConfig, Env, EnvError, EnvParser};
use taskies_storage::S3Config;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AppConfig {
    pub environment: Environment,
    pub host: String,
    pub port: u16,
    pub log_level: LogLevel,
    /// Hostnames (or `.suffix` patterns) browsers may call the API from, besides localhost.
    pub cors_allowed_origins: Vec<String>,
    pub db: DbConfig,
    pub attachments: AttachmentConfig,
    pub backups: BackupConfig,
    pub android: AndroidConfig,
    pub assistant: Option<super::AssistantConfig>,
}

/// The Android app this server vouches for (`docs/env.md`, "Android App"): Credential Manager
/// lets the app use security keys and passkeys of this host only when
/// `/.well-known/assetlinks.json` lists it. Off until the operator sets the fingerprints.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AndroidConfig {
    /// The app's package name (`ANDROID_PACKAGE`).
    pub package: String,
    /// SHA-256 fingerprints of the certificates the APK is signed with
    /// (`ANDROID_CERT_FINGERPRINTS`), uppercase hex pairs joined by colons.
    pub fingerprints: Vec<String>,
}

impl Default for AndroidConfig {
    fn default() -> Self {
        Self {
            package: "app.taskies".to_owned(),
            fingerprints: Vec::new(),
        }
    }
}

/// Server backups (`docs/env.md`, "Backups"): off until the operator sets `BACKUP_KEY`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BackupConfig {
    /// The folder backup files are written to (`BACKUP_DIR`), apart from attachments.
    pub dir: PathBuf,
    /// The age secret key backups are encrypted to (`BACKUP_KEY` or `BACKUP_KEY_FILE`).
    pub key: Option<BackupKey>,
    /// The most backups a user may keep (`BACKUP_KEEP_MAX`).
    pub keep: u16,
    /// Bytes of backups per user (`BACKUP_STORAGE_MB`); the oldest go first past it.
    pub storage: u64,
    /// Time between two "Back up now" requests of one user (`BACKUP_NOW_MINUTES`).
    pub interval: Duration,
}

impl Default for BackupConfig {
    fn default() -> Self {
        Self {
            dir: PathBuf::from("data/backups"),
            key: None,
            keep: 30,
            storage: 1024 * MIB,
            interval: Duration::from_secs(10 * 60),
        }
    }
}

/// The operator's age secret key; never printed.
#[derive(Clone, Eq, PartialEq)]
pub struct BackupKey(String);

impl BackupKey {
    pub fn new(key: String) -> Self {
        Self(key)
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for BackupKey {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("BackupKey([redacted])")
    }
}

/// Where attachment files live and how much each user may store (`docs/env.md`,
/// "Attachments").
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttachmentConfig {
    /// Where the files are kept (`ATTACHMENTS_STORAGE`).
    pub storage: StorageConfig,
    /// Bytes each user may store.
    pub quota: u64,
    /// How long a file whose record is deleted or missing is kept before cleanup.
    pub grace: Duration,
}

/// The blob store of attachment files.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum StorageConfig {
    /// A folder on local disk (`ATTACHMENTS_DIR`), the default.
    Local(PathBuf),
    /// An S3-compatible bucket (the `S3_*` variables).
    S3(S3Config),
}

impl Default for AttachmentConfig {
    fn default() -> Self {
        Self {
            storage: StorageConfig::Local(PathBuf::from("data/attachments")),
            quota: 1024 * MIB,
            grace: Duration::from_secs(24 * 60 * 60),
        }
    }
}

const MIB: u64 = 1024 * 1024;

/// The `AUTH_OPAQUE_SETUP` committed in `.env.sample`, which staging and production refuse.
const SAMPLE_OPAQUE_SETUP: &str = "opaque-v1:WSw6lCyyEEoHyikgt6hWSW033-5axKpy4QWJ1qzT1a5bCf5kzdEXv0u7a6vjDeCTLe49zMWiX5eRwSX0gw7ttvORLrbRslVGBMpL4pa36zFGaCeT5N3KEMiE0BZQCtMB_kVfN2y4Cv2Y__Bh7NAEhfM30T20zxf4f4xF8OODS1w";

/// Whether `value` is the sample setup: it names its suite (`opaque-v1:`, rsauth ADR-018), and rsauth
/// also accepts padded base64url, so trailing `=` and surrounding whitespace do not make it
/// another setup.
fn is_sample(value: &str) -> bool {
    value.trim().trim_end_matches('=') == SAMPLE_OPAQUE_SETUP
}

impl AppConfig {
    pub fn parse(env: &Env) -> Result<Self, EnvError> {
        let mut parser = EnvParser::new(env);
        let environment = parser.parse::<Environment>("ENVIRONMENT");
        let host = parser
            .optional("HOST")
            .unwrap_or_else(|| "127.0.0.1".to_owned());
        let port = parser.parse_or::<u16>("PORT", 3000);
        let log_level = parser.parse_or("LOG_LEVEL", LogLevel::Info);
        let cors_allowed_origins = parser
            .optional("CORS_ALLOWED_ORIGINS")
            .map(|value| comma_list(&value))
            .unwrap_or_default();

        let defaults = AttachmentConfig::default();
        let storage = storage(&mut parser, defaults.storage);
        let quota_mb = parser.parse_or::<u64>("ATTACHMENTS_QUOTA_MB", defaults.quota / MIB);
        let grace_hours = parser.parse_or::<u64>("ATTACHMENTS_GRACE_HOURS", 24);
        dev_mail(&mut parser, environment);
        let backups = backups(&mut parser);
        let android = android(&mut parser);
        let assistant = super::assistant::parse(&mut parser);

        if port == 0 {
            parser.reject("PORT");
        }
        // The sample's OPAQUE server setup is public: refuse it outside local development, also as
        // the setup a rotation keeps answering (rsauth ADR-017).
        if matches!(environment, Environment::Staging | Environment::Production) {
            for name in ["AUTH_OPAQUE_SETUP", "AUTH_OPAQUE_SETUP_PREVIOUS"] {
                if parser.optional(name).is_some_and(|value| is_sample(&value)) {
                    parser.reject(name);
                }
            }
        }
        if quota_mb == 0 || quota_mb > u64::MAX / MIB {
            parser.reject("ATTACHMENTS_QUOTA_MB");
        }
        if grace_hours == 0 || grace_hours > 24 * 365 {
            parser.reject("ATTACHMENTS_GRACE_HOURS");
        }
        parser.finish("api.config.env.invalid")?;

        Ok(Self {
            environment,
            host,
            port,
            log_level,
            cors_allowed_origins,
            db: DbConfig::parse(env)?,
            attachments: AttachmentConfig {
                storage,
                quota: quota_mb.saturating_mul(MIB),
                grace: Duration::from_secs(grace_hours.saturating_mul(60 * 60)),
            },
            backups,
            android,
            assistant,
        })
    }
}

/// `ATTACHMENTS_STORAGE`: `local` (default, `ATTACHMENTS_DIR`) or `s3` (the `S3_*`
/// variables; bucket and keys required, region `us-east-1` and the AWS endpoint of the region by
/// default).
fn storage(parser: &mut EnvParser<'_>, default: StorageConfig) -> StorageConfig {
    match parser.optional("ATTACHMENTS_STORAGE").as_deref() {
        None | Some("local") => parser
            .optional("ATTACHMENTS_DIR")
            .map_or(default, |dir| StorageConfig::Local(PathBuf::from(dir))),
        Some("s3") => {
            let region = parser
                .optional("S3_REGION")
                .unwrap_or_else(|| "us-east-1".to_owned());
            let endpoint = parser
                .optional("S3_ENDPOINT")
                .unwrap_or_else(|| S3Config::aws(&region));
            if !(endpoint.starts_with("https://") || endpoint.starts_with("http://")) {
                parser.reject("S3_ENDPOINT");
            }
            StorageConfig::S3(S3Config {
                endpoint,
                bucket: parser.required("S3_BUCKET"),
                access_key_id: parser.required("S3_ACCESS_KEY_ID"),
                secret_access_key: parser.required("S3_SECRET_ACCESS_KEY"),
                path_style: parser.parse_or("S3_PATH_STYLE", false),
                region,
            })
        }
        Some(_) => {
            parser.reject("ATTACHMENTS_STORAGE");
            default
        }
    }
}

/// The `BACKUP_*` variables. The key comes from `BACKUP_KEY`, or from the file
/// `BACKUP_KEY_FILE` names (kept apart from the database), and must be an age post-quantum
/// secret key (`age-keygen -pq`).
fn backups(parser: &mut EnvParser<'_>) -> BackupConfig {
    let defaults = BackupConfig::default();
    let dir = parser
        .optional("BACKUP_DIR")
        .map_or(defaults.dir, PathBuf::from);
    let key = match (
        parser.optional("BACKUP_KEY"),
        parser.optional("BACKUP_KEY_FILE"),
    ) {
        (Some(key), None) => Some(key),
        (None, Some(path)) => match std::fs::read_to_string(&path) {
            Ok(text) => text
                .lines()
                .map(str::trim)
                .find(|line| line.starts_with("AGE-SECRET-KEY-"))
                .map(str::to_owned)
                .or_else(|| {
                    parser.reject("BACKUP_KEY_FILE");
                    None
                }),
            Err(_) => {
                parser.reject("BACKUP_KEY_FILE");
                None
            }
        },
        (Some(_), Some(_)) => {
            parser.reject("BACKUP_KEY_FILE");
            None
        }
        (None, None) => None,
    };
    let key = key.and_then(|key| {
        if taskies_backup::recipient(&key).is_some() {
            Some(BackupKey(key.trim().to_owned()))
        } else {
            parser.reject(if parser.optional("BACKUP_KEY").is_some() {
                "BACKUP_KEY"
            } else {
                "BACKUP_KEY_FILE"
            });
            None
        }
    });
    let keep = parser.parse_or::<u16>("BACKUP_KEEP_MAX", defaults.keep);
    let storage_mb = parser.parse_or::<u64>("BACKUP_STORAGE_MB", defaults.storage / MIB);
    let minutes = parser.parse_or::<u64>("BACKUP_NOW_MINUTES", 10);
    if keep == 0 || keep > 1000 {
        parser.reject("BACKUP_KEEP_MAX");
    }
    if storage_mb == 0 || storage_mb > u64::MAX / MIB {
        parser.reject("BACKUP_STORAGE_MB");
    }
    if minutes > 24 * 60 {
        parser.reject("BACKUP_NOW_MINUTES");
    }
    BackupConfig {
        dir,
        key,
        keep,
        storage: storage_mb.saturating_mul(MIB),
        interval: Duration::from_secs(minutes.saturating_mul(60)),
    }
}

/// rsauth's mail switches for development, `AUTH_SMTP_LOG` (log instead of sending) and
/// `AUTH_SMTP_ALLOW_PLAIN` (a mail catcher without TLS), work only in `local`: elsewhere mail
/// must go out, encrypted.
fn dev_mail(parser: &mut EnvParser<'_>, environment: Environment) {
    if environment.is_local() {
        return;
    }
    for name in ["AUTH_SMTP_LOG", "AUTH_SMTP_ALLOW_PLAIN"] {
        if parser.parse_or(name, false) {
            parser.reject(name);
        }
    }
}

/// `ANDROID_PACKAGE` and `ANDROID_CERT_FINGERPRINTS`: a Java package name, and SHA-256
/// fingerprints as `keytool -list` prints them (32 hex pairs joined by colons, either case).
fn android(parser: &mut EnvParser<'_>) -> AndroidConfig {
    let defaults = AndroidConfig::default();
    let package = parser
        .optional("ANDROID_PACKAGE")
        .unwrap_or(defaults.package);
    let valid = package.split('.').count() > 1
        && package.split('.').all(|part| {
            part.starts_with(|first: char| first.is_ascii_alphabetic())
                && part
                    .chars()
                    .all(|char| char.is_ascii_alphanumeric() || char == '_')
        });
    if !valid {
        parser.reject("ANDROID_PACKAGE");
    }
    let fingerprints: Vec<String> = parser
        .optional("ANDROID_CERT_FINGERPRINTS")
        .map(|value| comma_list(&value))
        .unwrap_or_default()
        .into_iter()
        .map(|entry| entry.to_ascii_uppercase())
        .collect();
    let fingerprint = |entry: &String| {
        entry.split(':').count() == 32
            && entry
                .split(':')
                .all(|pair| pair.len() == 2 && pair.chars().all(|char| char.is_ascii_hexdigit()))
    };
    if !fingerprints.iter().all(fingerprint) {
        parser.reject("ANDROID_CERT_FINGERPRINTS");
    }
    AndroidConfig {
        package,
        fingerprints,
    }
}

fn comma_list(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(str::to_owned)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const DB: [(&str, &str); 5] = [
        ("DB_HOST", "localhost"),
        ("DB_PORT", "5432"),
        ("DB_NAME", "taskies"),
        ("DB_USER", "postgres"),
        ("DB_PASSWORD", "postgres"),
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
        assert!(config.cors_allowed_origins.is_empty());
        assert_eq!(config.attachments, AttachmentConfig::default());
        assert_eq!(config.backups, BackupConfig::default());
        assert_eq!(config.android, AndroidConfig::default());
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
            ("AUTH_OPAQUE_SETUP", SAMPLE_OPAQUE_SETUP),
        ]))
        .expect_err("sample setup");
        assert_eq!(error.fields, vec!["AUTH_OPAQUE_SETUP"]);
        AppConfig::parse(&env(&[
            ("ENVIRONMENT", "local"),
            ("AUTH_OPAQUE_SETUP", SAMPLE_OPAQUE_SETUP),
        ]))
        .expect("local may use it");
    }

    #[test]
    fn production_refuses_the_sample_as_the_previous_opaque_setup() {
        let error = AppConfig::parse(&env(&[
            ("ENVIRONMENT", "staging"),
            ("AUTH_OPAQUE_SETUP_PREVIOUS", SAMPLE_OPAQUE_SETUP),
        ]))
        .expect_err("sample setup");
        assert_eq!(error.fields, vec!["AUTH_OPAQUE_SETUP_PREVIOUS"]);
        AppConfig::parse(&env(&[
            ("ENVIRONMENT", "local"),
            ("AUTH_OPAQUE_SETUP_PREVIOUS", SAMPLE_OPAQUE_SETUP),
        ]))
        .expect("local may use it");
    }

    #[test]
    fn production_refuses_the_padded_sample_opaque_setup() {
        let padded = format!(" {SAMPLE_OPAQUE_SETUP}= ");
        for name in ["AUTH_OPAQUE_SETUP", "AUTH_OPAQUE_SETUP_PREVIOUS"] {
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
            ("CORS_ALLOWED_ORIGINS", "app.example.com, .example.org,"),
        ]))
        .expect("valid");
        assert_eq!(
            config.cors_allowed_origins,
            vec!["app.example.com", ".example.org"]
        );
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
}
