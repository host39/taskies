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
