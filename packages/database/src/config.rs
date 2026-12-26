//! Maps [`DbConfig`] into `sqlx` connection and pool options.

use std::time::Duration;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgSslMode};

use crate::types::{DbConfig, DbSsl};

const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

pub fn connect_options(config: &DbConfig) -> PgConnectOptions {
    let options = PgConnectOptions::new()
        .host(&config.host)
        .port(config.port)
        .database(&config.database)
        .username(&config.username)
        .password(&config.password);

    match &config.ssl {
        DbSsl::Disabled => options.ssl_mode(PgSslMode::Disable),
        DbSsl::Enabled { root_cert: None } => options.ssl_mode(PgSslMode::VerifyFull),
        DbSsl::Enabled {
            root_cert: Some(path),
        } => options.ssl_mode(PgSslMode::VerifyFull).ssl_root_cert(path),
    }
}

/// Pool sizing from the config. Callers may override, for example `max_connections(1)` for
/// one-shot migrate and seed runs.
pub fn pool_options(config: &DbConfig) -> PgPoolOptions {
    PgPoolOptions::new()
        .max_connections(config.pool_max)
        .acquire_timeout(config.connection_timeout)
        .idle_timeout(IDLE_TIMEOUT)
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
    use sqlx::{ConnectOptions, Connection};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::task::JoinHandle;
    use tokio_rustls::TlsAcceptor;
    use uuid::Uuid;

    use super::*;

    /// A Postgres look-alike on the loopback host that answers one `SSLRequest` with `S`, runs
    /// the TLS 1.3 handshake with a fresh self-signed certificate offering only the key exchange
    /// `groups`, and hangs up. Returns its certificate (PEM), its port, and the task that yields
    /// the group it negotiated.
    async fn serve(
        groups: Vec<&'static dyn SupportedKxGroup>,
    ) -> (String, u16, JoinHandle<Option<NamedGroup>>) {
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
            let (mut socket, _) = listener.accept().await.expect("connection");
            let mut request = [0; 8];
            socket.read_exact(&mut request).await.expect("SSLRequest");
            assert_eq!(request, [0, 0, 0, 8, 4, 210, 22, 47], "SSLRequest");
            socket.write_all(b"S").await.expect("SSL answer");
            let stream = acceptor.accept(socket).await.expect("handshake");
            stream
                .get_ref()
                .1
                .negotiated_key_exchange_group()
                .map(SupportedKxGroup::name)
        });
        (cert.pem(), port, server)
    }

    /// Servers that offer only the hybrid group, and servers that list classical groups first
    /// (rustls servers follow the client's order, so this checks the client's preference).
    #[tokio::test]
    async fn connects_over_hybrid_post_quantum_tls() {
        let groups: [Vec<&'static dyn SupportedKxGroup>; 2] = [
            vec![kx_group::X25519MLKEM768],
            vec![
                kx_group::X25519,
                kx_group::SECP256R1,
                kx_group::X25519MLKEM768,
            ],
        ];
        for groups in groups {
            let (pem, port, server) = serve(groups).await;
            let root = std::env::temp_dir().join(format!("taskies-db-{}.pem", Uuid::new_v4()));
            std::fs::write(&root, pem).expect("root certificate");
            let config = DbConfig {
                host: "127.0.0.1".to_owned(),
                port,
                database: "taskies".to_owned(),
                username: "taskies".to_owned(),
                password: "secret".to_owned(),
                ssl: DbSsl::Enabled {
                    root_cert: Some(root.clone()),
                },
                pool_max: 1,
                connection_timeout: Duration::from_secs(5),
            };
            // The look-alike hangs up after the handshake, so the connection itself fails.
            let connection = connect_options(&config).connect().await;
            if let Ok(connection) = connection {
                connection.close().await.ok();
            }
            std::fs::remove_file(&root).ok();
            let group = server.await.expect("server");
            assert_eq!(group, Some(NamedGroup::X25519MLKEM768));
        }
    }
}
