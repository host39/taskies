use rsauth::opaque::{Registration, generate_setup};
use rsauth::{AuthConfig, ClientInfo, EncryptionConfig, RsAuth, SignedIn};
use sqlx::PgPool;
use taskies_database::operations::migrate;

const SETUP: &str = "a-long-enough-setup-token";

pub(super) async fn register(pool: &PgPool, username: &str) -> (RsAuth, SignedIn) {
    migrate::prepare(pool, true).await.expect("migrated");
    let config = AuthConfig::builder()
        .public_url("https://tasks.example.com")
        .setup_token(SETUP)
        .opaque_setup(generate_setup())
        .encryption(
            EncryptionConfig::new("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
                .expect("valid key"),
        )
        .registration(rsauth::Signups::Open)
        .build()
        .expect("valid config");
    let auth = RsAuth::builder()
        .pool(pool.clone())
        .config(config)
        .build()
        .await
        .expect("built");
    // Password sign-in is OPAQUE only: rsauth's Rust client plays the browser.
    let password = "correct horse battery";
    let opaque = auth.opaque().expect("password sign-in");
    let (registration, request) = Registration::start(password, 15).expect("starts");
    let step = opaque
        .register_start(username, &request)
        .await
        .expect("answered");
    let registered = registration
        .finish(password, &step.response)
        .expect("finishes");
    let signed = opaque
        .register_finish(
            step.token.expose(),
            username,
            Some(SETUP),
            &registered.upload,
            &ClientInfo::new(None, "test"),
        )
        .await
        .expect("registered");
    // Repository tests need a real owner, but never read a vault header or open a key.
    sqlx::query(
        "INSERT INTO auth.vaults (user_id, created_at, updated_at, epoch, kid, verifier, seal, scheme)
         VALUES ($1, now(), now(), 1, 'fixture', 'fixture', 'fixture', 'rsauth/v1')",
    )
    .bind(signed.user.id.as_uuid())
    .execute(pool)
    .await
    .expect("vault owner");
    (auth, signed)
}
