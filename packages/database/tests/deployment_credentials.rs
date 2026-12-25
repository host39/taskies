use taskies_database::{DbConfig, ReadonlyConfig, env::Env};

#[test]
fn refuses_the_public_readonly_password_outside_local() {
    let parse = |environment, password| {
        ReadonlyConfig::parse(&Env::from([
            ("ENVIRONMENT", environment),
            ("DB_READONLY_USER", "readonly"),
            ("DB_READONLY_PASSWORD", password),
        ]))
    };
    for environment in ["development", "staging", "production"] {
        assert_eq!(
            parse(environment, "readonly")
                .expect_err("public password")
                .fields,
            ["DB_READONLY_PASSWORD"],
        );
        assert!(parse(environment, "reporting-test-password").is_ok());
    }
    assert!(parse("local", "readonly").is_ok());
}

#[test]
fn refuses_the_public_database_password_outside_local() {
    let parse = |environment| {
        DbConfig::parse(&Env::from([
            ("ENVIRONMENT", environment),
            ("DB_HOST", "localhost"),
            ("DB_PORT", "5432"),
            ("DB_NAME", "taskies"),
            ("DB_USER", "postgres"),
            ("DB_PASSWORD", "postgres"),
        ]))
    };
    for environment in ["development", "staging", "production"] {
        assert_eq!(
            parse(environment).expect_err("public password").fields,
            ["DB_PASSWORD"]
        );
    }
    assert!(parse("local").is_ok());
}
