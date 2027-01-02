use std::process::Command;

use rsauth::base64url::encode;
use rsauth::opaque::{Login, Registration, generate_setup};
use rsauth::testing::Fakes;
use rsauth::{AuthConfig, ClientInfo, EncryptionConfig, RsAuth, SignIn};
use sqlx::{ConnectOptions, PgPool};
use taskies_database::operations::migrate;

const ORIGIN: &str = "https://tasks.example.com";
const USERNAME: &str = "workspace_admin";
const PASSWORD: &str = "correct horse battery";
const SETUP: &str = "a-long-enough-setup-token";

fn run_server(pool: &PgPool, args: &[&str]) {
    let options = pool.connect_options();
    let credentials = options.to_url_lossy();
    let result = Command::new(env!("CARGO_BIN_EXE_server"))
        .args(args)
        .env_clear()
        .env("ENVIRONMENT", "local")
        .env("DB_HOST", options.get_host())
        .env("DB_PORT", options.get_port().to_string())
        .env("DB_NAME", options.get_database().expect("test database"))
        .env("DB_USER", options.get_username())
        .env(
            "DB_PASSWORD",
            credentials.password().expect("test database password"),
        )
        .output()
        .expect("server command");
    assert!(
        result.status.success(),
        "server {} failed: {}",
        args[0],
        String::from_utf8_lossy(&result.stderr)
    );
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn unlock_and_after_restore_keep_the_admin_account_usable(pool: PgPool) {
    migrate::prepare(&pool, true).await.expect("migrated");
    let config = AuthConfig::builder()
        .public_url(ORIGIN)
        .setup_token(SETUP)
        .opaque_setup(generate_setup())
        .encryption(EncryptionConfig::new(Fakes::ENCRYPTION_KEY).expect("fixture key"))
        .build()
        .expect("valid auth config");
    let auth = RsAuth::builder()
        .pool(pool.clone())
        .config(config)
        .build()
        .await
        .expect("auth started");
    let client = ClientInfo::new(None, "operator command regression");
    let opaque = auth.opaque().expect("password sign-in enabled");
    let (registration, request) = Registration::start(PASSWORD, 15).expect("starts registration");
    let challenge = opaque
        .register_start(USERNAME, &request)
        .await
        .expect("server starts registration");
    let upload = registration
        .finish(PASSWORD, &challenge.response)
        .expect("prepares registration");
    let initial = opaque
        .register_finish(
            challenge.token.expose(),
            "Workspace Admin",
            Some(SETUP),
            &upload.upload,
            &client,
        )
        .await
        .expect("registered administrator");

    for _ in 0..auth.config().lockout_threshold() {
        let (_, request) = Login::start("a wrong password").expect("starts login");
        let attempt = opaque
            .login_start(USERNAME, &request, &client)
            .await
            .expect("starts attempt");
        assert!(
            opaque
                .login_finish(attempt.token.expose(), &[7; 64], "invalid proof", &client)
                .await
                .is_err()
        );
    }
    let (_, request) = Login::start(PASSWORD).expect("starts login");
    match opaque.login_start(USERNAME, &request, &client).await {
        Err(error) => assert_eq!(error.code(), "ACCOUNT_LOCKED"),
        Ok(_) => panic!("administrator should be locked"),
    }

    run_server(&pool, &["unlock", USERNAME]);
    let sign_in = async || {
        let (login, request) = Login::start(PASSWORD).expect("starts login");
        let challenge = opaque
            .login_start(USERNAME, &request, &client)
            .await
            .expect("login starts");
        let finished = login
            .finish(PASSWORD, &challenge.response)
            .expect("password proves");
        let proof =
            rsauth::bind_to_server(ORIGIN, &encode(&finished.session_key)).expect("origin proof");
        let verified = opaque
            .login_finish(
                challenge.token.expose(),
                &finished.finalization,
                &proof,
                &client,
            )
            .await
            .expect("valid login");
        match verified.outcome {
            SignIn::Session(signed) => signed,
            _ => panic!("expected an administrator session"),
        }
    };
    let before_restore = sign_in().await;
    assert_eq!(before_restore.user.id, initial.user.id);
    assert!(
        auth.service()
            .verify(before_restore.token.expose())
            .await
            .is_ok()
    );

    run_server(&pool, &["after-restore"]);
    assert!(auth.service().verify(initial.token.expose()).await.is_err());
    assert!(
        auth.service()
            .verify(before_restore.token.expose())
            .await
            .is_err()
    );
    let after_restore = sign_in().await;
    assert_eq!(after_restore.user.id, initial.user.id);
    assert!(
        auth.service()
            .verify(after_restore.token.expose())
            .await
            .is_ok()
    );
}
