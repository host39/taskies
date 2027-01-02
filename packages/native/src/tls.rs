//! TLS for the app's outbound requests (`@tauri-apps/plugin-http`, which runs reqwest on rustls):
//! the aws-lc-rs provider with the hybrid post-quantum key exchange X25519MLKEM768 first, and
//! X25519, P-256, and P-384 as fallbacks. reqwest takes the process default provider when one is
//! installed and builds on ring (no ML-KEM) otherwise, so [`install`] runs before any client.

/// Installs aws-lc-rs as the process default provider. Does nothing when one is installed.
pub fn install() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use rcgen::{CertifiedKey, generate_simple_self_signed};
    use rustls::crypto::aws_lc_rs::{self, kx_group};
    use rustls::crypto::{CryptoProvider, SupportedKxGroup};
    use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
    use rustls::version::TLS13;
    use rustls::{NamedGroup, ServerConfig};
    use tauri_plugin_http::reqwest;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::task::JoinHandle;
    use tokio_rustls::TlsAcceptor;

    use super::*;

    /// A one-request HTTPS server on the loopback host with a fresh self-signed certificate,
    /// TLS 1.3 only, that offers just the key exchange `groups` and answers `body`. Returns its
    /// certificate (DER), its port, and the task that yields the group it negotiated.
    async fn serve(
        groups: Vec<&'static dyn SupportedKxGroup>,
        body: &'static str,
    ) -> (Vec<u8>, u16, JoinHandle<Option<NamedGroup>>) {
        let CertifiedKey { cert, signing_key } =
            generate_simple_self_signed(vec!["127.0.0.1".to_owned()]).expect("certificate");
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(signing_key.serialize_der()));
        let provider = CryptoProvider {
            kx_groups: groups,
            ..aws_lc_rs::default_provider()
        };
        let config = ServerConfig::builder_with_provider(Arc::new(provider))
            .with_protocol_versions(&[&TLS13])
            .expect("versions")
            .with_no_client_auth()
            .with_single_cert(vec![cert.der().clone()], key)
            .expect("server configuration");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let port = listener.local_addr().expect("address").port();
        let acceptor = TlsAcceptor::from(Arc::new(config));
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("connection");
            let mut stream = acceptor.accept(socket).await.expect("handshake");
            let group = stream
                .get_ref()
                .1
                .negotiated_key_exchange_group()
                .map(SupportedKxGroup::name);
            let mut request = Vec::new();
            let mut buffer = [0; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = stream.read(&mut buffer).await.expect("request");
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
            }
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            stream
                .write_all(format!("{head}{body}").as_bytes())
                .await
                .expect("response");
            stream.shutdown().await.ok();
            group
        });
        (cert.der().to_vec(), port, server)
    }

    /// The plugin's reqwest, after [`install`], against servers that offer only the hybrid group
    /// and servers that list classical groups first (rustls servers follow the client's order,
    /// so the second case checks the client's preference, not only its offer).
    #[tokio::test]
    async fn fetches_over_hybrid_post_quantum_tls() {
        install();
        let servers: [Vec<&'static dyn SupportedKxGroup>; 2] = [
            vec![kx_group::X25519MLKEM768],
            vec![
                kx_group::X25519,
                kx_group::SECP256R1,
                kx_group::X25519MLKEM768,
            ],
        ];
        for groups in servers {
            let (der, port, server) = serve(groups, "ok").await;
            let client = reqwest::Client::builder()
                .no_proxy()
                .add_root_certificate(reqwest::Certificate::from_der(&der).expect("root"))
                .build()
                .expect("client");
            let response = client
                .get(format!("https://127.0.0.1:{port}/"))
                .send()
                .await
                .expect("fetched");
            assert_eq!(response.text().await.expect("body"), "ok");
            let group = server.await.expect("server");
            assert_eq!(group, Some(NamedGroup::X25519MLKEM768));
        }
    }
}
