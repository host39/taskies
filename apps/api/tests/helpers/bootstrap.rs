use rustls::NamedGroup;
use rustls::crypto::CryptoProvider;

use super::*;

/// This binary links rustls with both ring and aws-lc-rs, so TLS clients need a process default.
/// `install_tls` makes it aws-lc-rs with the hybrid post-quantum group first.
#[test]
fn installs_post_quantum_tls() {
    install_tls();
    let provider = CryptoProvider::get_default().expect("a process default");
    let groups: Vec<NamedGroup> = provider
        .kx_groups
        .iter()
        .map(|group| group.name())
        .collect();
    assert_eq!(groups.first(), Some(&NamedGroup::X25519MLKEM768));
    assert!(groups.contains(&NamedGroup::X25519), "classical fallback");
}

#[test]
fn email_links_name_the_public_server_without_changing_other_fields() {
    let mut vars = HashMap::from([
        (
            "AUTH_PUBLIC_URL".to_owned(),
            "https://sync.example".to_owned(),
        ),
        (
            "AUTH_EMAIL_LINK_URL".to_owned(),
            "https://app.example/auth/email?lang=fr&server=previous".to_owned(),
        ),
        (
            "AUTH_PASSWORD_RECOVERY_URL".to_owned(),
            "https://app.example/auth/recover".to_owned(),
        ),
    ]);
    identify_mail_server(&mut vars);
    assert_eq!(
        vars["AUTH_EMAIL_LINK_URL"],
        "https://app.example/auth/email?lang=fr&server=https%3A%2F%2Fsync.example"
    );
    assert_eq!(
        vars["AUTH_PASSWORD_RECOVERY_URL"],
        "https://app.example/auth/recover?server=https%3A%2F%2Fsync.example"
    );
}
