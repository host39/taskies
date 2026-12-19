use rustls::{ClientConfig, NamedGroup, RootCertStore};

use super::*;

/// This binary links rustls with both ring and aws-lc-rs, where `ClientConfig::builder()`
/// panics without a process default. After `install_tls` it builds on aws-lc-rs with the
/// hybrid post-quantum group first.
#[test]
fn installs_post_quantum_tls() {
    install_tls();
    let config = ClientConfig::builder()
        .with_root_certificates(RootCertStore::empty())
        .with_no_client_auth();
    let groups: Vec<NamedGroup> = config
        .crypto_provider()
        .kx_groups
        .iter()
        .map(|group| group.name())
        .collect();
    assert_eq!(groups.first(), Some(&NamedGroup::X25519MLKEM768));
    assert!(groups.contains(&NamedGroup::X25519), "classical fallback");
}
