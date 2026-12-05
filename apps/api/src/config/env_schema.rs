//! API configuration parsed from environment variables. See `docs/env.md`. The `AUTH_*`
//! variables are rsauth's, parsed by `rsauth::AuthConfig` in the composition root.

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

        if port == 0 {
            parser.reject("PORT");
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
}
