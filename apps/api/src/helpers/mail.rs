//! The API's rsauth [`Mailer`] for email sign-in: SMTP through `lettre` (tokio, rustls on aws-lc-rs
//! with the hybrid post-quantum key exchange X25519MLKEM768 first),
//! or, in `local` without `SMTP_URL`, a log line instead of a message. See `docs/env.md`, "Mail".
//! Codes and links are secrets: whoever reads them can sign in. They are never logged, except by
//! [`LogMailer`] with `SMTP_LOG_MESSAGES=true`, which the configuration allows in `local` only.

use std::sync::Arc;

use async_trait::async_trait;
use lettre::message::{Mailbox, MultiPart};
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
use rsauth::{AuthError, AuthResult, Mail, Mailer};
use taskies_core::BoxError;

use crate::config::MailConfig;

/// The mailer for `config`; `None` for [`MailConfig::Off`].
pub fn mailer(config: &MailConfig) -> Result<Option<Arc<dyn Mailer>>, BoxError> {
    Ok(match config {
        MailConfig::Off => None,
        MailConfig::Log { messages } => {
            tracing::warn!(messages, "api.mail.disabled");
            Some(Arc::new(LogMailer {
                messages: *messages,
            }))
        }
        MailConfig::Smtp { url, from } => Some(Arc::new(SmtpMailer::new(url, from)?)),
    })
}

/// Sends through an SMTP server, over TLS (`smtps://`) or STARTTLS (`tls=required`).
pub struct SmtpMailer {
    transport: AsyncSmtpTransport<Tokio1Executor>,
    from: Mailbox,
}

impl SmtpMailer {
    /// Checks the URL and the sender; connects on the first message. Must run inside a Tokio
    /// runtime (the connection pool).
    pub fn new(url: &str, from: &str) -> Result<Self, BoxError> {
        // The error of `from_url` may quote the URL, password included: keep it out of the log.
        let transport = AsyncSmtpTransport::<Tokio1Executor>::from_url(url)
            .map_err(|_| "api.mail.url.invalid")?
            .build();
        let from = from.parse().map_err(|_| "api.mail.from.invalid")?;
        Ok(Self { transport, from })
    }
}

#[async_trait]
impl Mailer for SmtpMailer {
    async fn send(&self, mail: &Mail) -> AuthResult<()> {
        let message = message(&self.from, mail)?;
        self.transport
            .send(message)
            .await
            .map_err(|error| AuthError::internal("api.mail.send.failed", error))?;
        tracing::info!(to = %mail.recipient(), purpose = ?mail.purpose(), "api.mail.sent");
        Ok(())
    }
}

/// The message to send: plain text and HTML alternatives.
fn message(from: &Mailbox, mail: &Mail) -> AuthResult<Message> {
    let to: Mailbox = mail
        .to()
        .parse()
        .map_err(|error| AuthError::internal("api.mail.address.invalid", error))?;
    Message::builder()
        .from(from.clone())
        .to(to)
        .subject(mail.subject())
        .multipart(MultiPart::alternative_plain_html(
            mail.text().to_owned(),
            mail.html().to_owned(),
        ))
        .map_err(|error| AuthError::internal("api.mail.build.failed", error))
}

/// **Development only** (`local` without `SMTP_URL`): sends nothing. Logs that a message would
/// have gone out, with the masked recipient; with `messages`, also its code and link.
#[derive(Clone, Copy, Debug, Default)]
pub struct LogMailer {
    pub messages: bool,
}

#[async_trait]
impl Mailer for LogMailer {
    async fn send(&self, mail: &Mail) -> AuthResult<()> {
        if self.messages {
            tracing::warn!(
                to = %mail.recipient(),
                purpose = ?mail.purpose(),
                code = mail.code(),
                link = mail.link(),
                "api.mail.logged-local-only"
            );
        } else {
            tracing::info!(to = %mail.recipient(), purpose = ?mail.purpose(), "api.mail.not-sent");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::time::Duration;

    use axum::http::StatusCode;
    use lettre::transport::smtp::client::{Certificate, CertificateStore, Tls, TlsParameters};
    use rcgen::{CertifiedKey, generate_simple_self_signed};
    use rsauth::testing::{FakeMailer, FakeVerifier};
    use rustls::crypto::aws_lc_rs::{self, kx_group};
    use rustls::crypto::{CryptoProvider, SupportedKxGroup};
    use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
    use rustls::version::TLS13;
    use rustls::{NamedGroup, ServerConfig};
    use serde_json::json;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    use super::*;
    use crate::helpers::testing::{call, get, signin_app};

    const ADDRESS: &str = "jane@example.com";

    /// The last mail to `address`; the route sends it after answering.
    async fn mail(mailer: &FakeMailer, address: &str) -> Mail {
        for _ in 0..100 {
            if let Some(mail) = mailer.last(address) {
                return mail;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("no mail to {address}");
    }

    #[tokio::test]
    async fn setup_reports_every_method() {
        let (app, _) = signin_app().await;
        let response = get(app, "/api/auth/setup").await;
        assert_eq!(response.status, StatusCode::OK);
        let data = &response.body["data"];
        assert_eq!(data["methods"], json!(["password", "oidc", "email"]));
        assert_eq!(data["oidc"]["name"], "Authelia");
        assert_eq!(data["oidc"]["clientId"], "taskies");
        assert!(data["oidc"]["issuer"].is_string());
    }

    #[tokio::test]
    async fn email_code_signs_in() {
        let (app, fakes) = signin_app().await;
        let body = json!({ "email": ADDRESS });
        let response = call(&app, "POST", "/api/auth/email/start", None, Some(body)).await;
        assert_eq!(response.status, StatusCode::ACCEPTED, "{}", response.body);
        assert!(response.body["data"]["expiresInSecs"].is_u64());

        let sent = mail(&fakes.mailer, ADDRESS).await;
        assert!(sent.subject().contains("Taskies"));
        let link = sent.link().expect("link");
        assert!(link.starts_with("http://localhost:4000/auth/email#token="));
        let body = json!({ "email": ADDRESS, "code": sent.code() });
        let response = call(&app, "POST", "/api/auth/email/verify", None, Some(body)).await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.body);
        let token = response.body["data"]["token"].as_str().expect("token");
        let sync = call(&app, "GET", "/api/v1/sync/status", Some(token), None).await;
        assert_eq!(sync.status, StatusCode::OK, "{}", sync.body);
    }

    #[tokio::test]
    async fn email_link_signs_in_once() {
        let (app, fakes) = signin_app().await;
        let body = json!({ "email": ADDRESS });
        call(&app, "POST", "/api/auth/email/start", None, Some(body)).await;
        let token = FakeMailer::token(&mail(&fakes.mailer, ADDRESS).await).expect("token");
        let body = json!({ "token": token });
        let first = call(
            &app,
            "POST",
            "/api/auth/email/verify",
            None,
            Some(body.clone()),
        )
        .await;
        assert_eq!(first.status, StatusCode::OK, "{}", first.body);
        let again = call(&app, "POST", "/api/auth/email/verify", None, Some(body)).await;
        assert_eq!(again.status, StatusCode::UNAUTHORIZED);
        assert_eq!(again.body["code"], "INVALID_CODE");
    }

    #[tokio::test]
    async fn oidc_exchange_needs_the_nonce() {
        let (app, fakes) = signin_app().await;
        let identity = FakeVerifier::openid("sub-jane", Some("jane"), Some("Jane"), "nonce-1");
        fakes.oidc.accept("id.jane", identity);
        let wrong = json!({ "idToken": "id.jane", "nonce": "nonce-2" });
        let response = call(&app, "POST", "/api/auth/oidc/session", None, Some(wrong)).await;
        assert_eq!(response.status, StatusCode::UNAUTHORIZED);
        let body = json!({ "idToken": "id.jane", "nonce": "nonce-1" });
        let response = call(&app, "POST", "/api/auth/oidc/session", None, Some(body)).await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.body);
        // New accounts wait for approval by default.
        assert_eq!(response.body["data"]["user"]["pending"], true);
    }

    #[tokio::test]
    async fn builds_the_message() {
        let (app, fakes) = signin_app().await;
        let body = json!({ "email": ADDRESS });
        call(&app, "POST", "/api/auth/email/start", None, Some(body)).await;
        let sent = mail(&fakes.mailer, ADDRESS).await;
        let from: Mailbox = "Taskies <taskies@example.com>".parse().expect("mailbox");
        let message = message(&from, &sent).expect("message");
        let raw = String::from_utf8(message.formatted()).expect("utf-8");
        assert!(raw.contains("To: jane@example.com"));
        assert!(raw.contains("multipart/alternative"));
        assert!(LogMailer::default().send(&sent).await.is_ok());
    }

    // The connection pool runs on Tokio.
    #[tokio::test]
    async fn checks_url_and_sender() {
        assert!(SmtpMailer::new("smtps://user:secret@mail.example.com", "a@example.com").is_ok());
        let error = SmtpMailer::new("smtp://user:secret@mail.example.com:587?tls=required", "x")
            .err()
            .expect("invalid sender");
        assert_eq!(error.to_string(), "api.mail.from.invalid");
        let error = SmtpMailer::new("ftp://user:secret@mail.example.com", "a@example.com")
            .err()
            .expect("invalid url");
        assert!(!error.to_string().contains("secret"));
    }

    /// An SMTP server behind TLS (`smtps://`) on the loopback host with a fresh self-signed
    /// certificate, TLS 1.3 only, that offers just the key exchange `groups` and says `250` to
    /// everything but `QUIT`. Returns its certificate (DER), its port, and the channel that
    /// yields the group it negotiated once the handshake is done.
    async fn serve(
        groups: Vec<&'static dyn SupportedKxGroup>,
    ) -> (Vec<u8>, u16, mpsc::Receiver<Option<NamedGroup>>) {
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
        let (sender, receiver) = mpsc::channel();
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("connection");
            let stream = acceptor.accept(socket).await.expect("handshake");
            let group = stream
                .get_ref()
                .1
                .negotiated_key_exchange_group()
                .map(|group| group.name());
            sender.send(group).expect("group");
            let mut stream = BufReader::new(stream);
            stream
                .write_all(b"220 127.0.0.1 ESMTP\r\n")
                .await
                .expect("greeting");
            let mut line = String::new();
            while stream.read_line(&mut line).await.unwrap_or(0) > 0 {
                let quit = line.trim().eq_ignore_ascii_case("QUIT");
                let answer: &[u8] = if quit { b"221 bye\r\n" } else { b"250 ok\r\n" };
                stream.write_all(answer).await.expect("answer");
                if quit {
                    break;
                }
                line.clear();
            }
        });
        (cert.der().to_vec(), port, receiver)
    }

    /// lettre builds its own rustls configuration on the process default provider, or on
    /// aws-lc-rs when none is installed: servers that offer only the hybrid group, and servers
    /// that list classical groups first (rustls servers follow the client's order), both end up
    /// on `X25519MLKEM768`.
    #[tokio::test]
    async fn sends_over_hybrid_post_quantum_tls() {
        let servers: [Vec<&'static dyn SupportedKxGroup>; 2] = [
            vec![kx_group::X25519MLKEM768],
            vec![
                kx_group::X25519,
                kx_group::SECP256R1,
                kx_group::X25519MLKEM768,
            ],
        ];
        for groups in servers {
            let (der, port, group) = serve(groups).await;
            let tls = TlsParameters::builder("127.0.0.1".to_owned())
                .certificate_store(CertificateStore::None)
                .add_root_certificate(Certificate::from_der(der).expect("root"))
                .build_rustls()
                .expect("TLS parameters");
            let transport: AsyncSmtpTransport<Tokio1Executor> =
                AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous("127.0.0.1")
                    .port(port)
                    .tls(Tls::Wrapper(tls))
                    .build();
            assert!(transport.test_connection().await.expect("connected"));
            let group = group.try_recv().expect("handshake");
            assert_eq!(group, Some(NamedGroup::X25519MLKEM768));
        }
    }

    #[test]
    fn builds_without_a_mailer_when_off() {
        assert!(mailer(&MailConfig::Off).expect("built").is_none());
    }
}
