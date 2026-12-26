//! The real hosted router, with the disposable Authelia issuer's CA as its only trust anchor.
use std::env;
use std::path::PathBuf;
use std::process::Command;

use rustls::RootCertStore;
use rustls::pki_types::{CertificateDer, pem::PemObject};
use tokio::net::TcpListener;

use crate::client::{Server, config, parse};
use crate::http;

#[tokio::test]
#[ignore = "run through apps/api/tests/authelia/run.sh with AUTHELIA_TEST_MODE=hosted"]
async fn hosted_mcp_chromium_authelia() {
    let fixture = PathBuf::from(env::var_os("AUTHELIA_TEST_DIR").expect("fixture directory"));
    let mut roots = RootCertStore::empty();
    let ca = CertificateDer::from_pem_file(fixture.join("ca.pem")).expect("fixture CA");
    roots.add(ca).expect("trust fixture CA");
    let api = parse("http://127.0.0.1:5486").expect("API");
    let server = Server::with_tls(api, config(roots).expect("TLS"));
    let listener = TcpListener::bind("127.0.0.1:5489")
        .await
        .expect("hosted MCP");
    let base = format!("http://{}", listener.local_addr().expect("address"));
    let router = http::router(server, &base, Vec::new()).expect("hosted router");
    tokio::spawn(async move { axum::serve(listener, router).await });

    let status = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../api/tests/authelia/browser.mjs"
            ))
            .arg(fixture)
            .arg(env::var_os("AUTHELIA_TEST_PIN").expect("certificate pin"))
            .arg(base)
            .status()
    })
    .await
    .expect("browser task")
    .expect("Node");
    assert!(status.success(), "Authelia browser sign-in failed");
}
