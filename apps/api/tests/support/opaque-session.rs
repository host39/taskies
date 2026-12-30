//! Registers a new account over OPAQUE (rsauth ADR-011) on a running API and signs it in, for the
//! Bruno smoke tests (`scripts/test-bruno.sh`): a collection cannot run an OPAQUE client, so this
//! plays the client with rsauth's Rust one and writes `<username> <token>` to stdout. With a
//! fourth argument, writes a sealed file there and emits a Bruno environment instead.
//!
//! `cargo run -p taskies-api --example opaque-session -- <base url> <setup token> <public url>`,
//! the last one the server's `AUTH_PUBLIC_URL`. The first account of a database takes the setup
//! token; later ones need `AUTH_REGISTRATION=open`.
//! It refuses any server but this machine's (`localhost`, `127.0.0.1`, `[::1]`), and the
//! account's password is random and never printed.

use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::Method;
use rsauth::base64url::{decode, encode};
use rsauth::opaque::Registration;
use rsauth::ports::HmacHasher;
use rsauth::testing::solve_captcha;
use rsauth::vault::{
    Access, Caller, KeyRing, Keys, Memory, Operation, OsRandom, People, Planned, Sharing,
};
use serde_json::{Value, json};
use taskies_client::{Api, sync};
use taskies_crypto::{Part, seal, seal_file, seal_part};
use taskies_mcp::client::Server;

type Failure = Box<dyn std::error::Error>;

async fn register(
    server: &Server,
    username: &str,
    password: &str,
    setup: &str,
) -> Result<(), Failure> {
    let (registration, request) = Registration::start(password, 15)?;
    let body = json!({ "username": username, "registrationRequest": encode(&request) });
    let started = server
        .send(
            Method::POST,
            "api/auth/opaque/register/start",
            None,
            Some(&body),
        )
        .await?;
    if !started.ok() {
        return Err(started.error().into());
    }
    let data = &started.body["data"];
    let response = data["registrationResponse"]
        .as_str()
        .and_then(decode)
        .ok_or("the registration answer has no registration response")?;
    let upload = registration.finish(password, &response)?.upload;
    let body = json!({
        "registration": data["registration"],
        "displayName": "Bruno",
        "setupToken": setup,
        "registrationRecord": encode(&upload),
    });
    let finished = server
        .send(
            Method::POST,
            "api/auth/opaque/register/finish",
            None,
            Some(&body),
        )
        .await?;
    if !finished.ok() {
        return Err(finished.error().into());
    }
    Ok(())
}

async fn captcha(server: &Server) -> Result<String, Failure> {
    let response = server
        .send(Method::GET, "api/auth/email/captcha", None, None)
        .await?;
    if !response.ok() {
        return Err(response.error().into());
    }
    let challenge = serde_json::from_value(response.body)?;
    Ok(solve_captcha(&HmacHasher, &challenge))
}

/// The unknown-account check happens only after the project has a sharing group.
async fn group(
    server: &Server,
    token: &str,
    account: &str,
    keys: &Keys,
) -> Result<(String, Keys), Failure> {
    let answer = server
        .send(Method::GET, "api/auth/sharing", Some(token), None)
        .await?;
    if !answer.ok() {
        return Err(answer.error().into());
    }
    let sharing: Sharing = serde_json::from_value(answer.body["data"].clone())?;
    let (identity, trust) = sharing.open(keys, account, 0, Access::Server)?;
    let caller = Caller {
        identity: &identity,
        keys,
        access: Access::Server,
    };
    let id = taskies_crypto::list_group(account, "home");
    let operations = [Operation::Create {
        group: id.clone(),
        parent: None,
    }];
    let Planned::Ready(plan) = KeyRing::new().plan(
        &mut OsRandom,
        caller,
        (&trust, sharing.revision),
        &operations,
        &People::default(),
    )?
    else {
        return Err("the list key plan did not create a group".into());
    };
    let created = server
        .send(
            Method::POST,
            "api/v1/lists/keys",
            Some(token),
            Some(&json!({ "keys": plan.request(), "lists": ["home"] })),
        )
        .await?;
    if !created.ok() {
        return Err(created.error().into());
    }
    let key = plan
        .group(&id)
        .ok_or("the plan omitted the list key")?
        .keys()
        .clone();
    Ok((id, key))
}

fn fixtures(
    file: &str,
    username: &str,
    token: &str,
    keys: &Keys,
    group: &(String, Keys),
    [email_captcha, recovery_captcha]: [String; 2],
) -> Result<(), Failure> {
    const NOW: i64 = 1_796_376_600_000;
    let (group_id, group_keys) = group;
    let named = |id: &str, name: &str, updated: i64| json!({ "id": id, "name": name, "createdAt": NOW, "updatedAt": updated });
    let label =
        |id, name, updated| seal(keys, &mut OsRandom, "labels", id, &named(id, name, updated));
    let project = seal_part(
        group_keys,
        &mut OsRandom,
        Part::Shared,
        "projects",
        "home",
        &named("home", "Home", NOW),
    )?;
    let owner = seal_part(
        keys,
        &mut OsRandom,
        Part::Own,
        "projects",
        "home",
        &json!({ "group": group_id }),
    )?;
    let metadata: Value = json!({
        "id": "bruno-file", "taskId": "bruno-task", "name": "Notes.html", "mimeType": "text/html",
        "size": 5, "sha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
        "createdAt": NOW, "updatedAt": NOW,
    });
    let attachment = seal(keys, &mut OsRandom, "attachments", "bruno-file", &metadata)?;
    let mut sealer = seal_file(keys, &mut OsRandom, "bruno-file");
    let mut bytes = sealer.header().to_vec();
    bytes.extend(sealer.seal(b"hello", true)?);
    std::fs::write(file, &bytes)?;

    let mut output = std::io::stdout().lock();
    writeln!(output, "vars {{")?;
    writeln!(output, "  username: {username}")?;
    writeln!(output, "  token: {token}")?;
    writeln!(output, "  kid: {}", keys.kid())?;
    writeln!(output, "  label: {}", label("l1", "Home", NOW)?.sealed)?;
    writeln!(
        output,
        "  older: {}",
        label("l1", "Older", NOW - 100_000)?.sealed
    )?;
    writeln!(
        output,
        "  rules: {}",
        label("l-rules", "errands", NOW)?.sealed
    )?;
    writeln!(output, "  group: {group_id}")?;
    writeln!(output, "  groupKid: {}", project.kid)?;
    writeln!(output, "  project: {}", project.sealed)?;
    writeln!(output, "  projectOwner: {}", owner.sealed)?;
    writeln!(output, "  attachment: {}", attachment.sealed)?;
    writeln!(output, "  fileSize: {}", bytes.len())?;
    writeln!(output, "  emailCaptcha: {email_captcha}")?;
    writeln!(output, "  recoveryCaptcha: {recovery_captcha}")?;
    writeln!(output, "}}")?;
    Ok(())
}

fn main() -> Result<(), Failure> {
    let mut args = std::env::args().skip(1);
    let base = args
        .next()
        .unwrap_or_else(|| "http://localhost:3000".to_owned());
    if base == "--generate-setup" {
        writeln!(std::io::stdout(), "{}", rsauth::opaque::generate_setup())?;
        return Ok(());
    }
    let setup = args.next().unwrap_or_default();
    let public = args.next().unwrap_or_else(|| base.clone());
    let file = args.next();
    if !local(&base) {
        return Err(format!(
            "{base} is not this machine: this example only runs against a local API"
        )
        .into());
    }
    let password = format!("bruno-{}", uuid::Uuid::new_v4().simple());
    let username = format!(
        "bruno_{}",
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis()
    );
    // Keep the HTTP connection driver running during synchronous fixture work.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let server = Server::new(&base)?.opened_at(&public)?;
        register(&server, &username, &password, &setup).await?;
        let session =
            taskies_client::signin::password(&server, &username, &password, None, "bruno")
                .await?
                .session;
        let token = session.token.as_str();
        if let Some(file) = file {
            let memory = Memory::new();
            sync::setup(&server, token, &memory).await?;
            let (keys, _) = sync::follow(&server, token, None, &memory).await?;
            let group = group(&server, token, &session.account, &keys).await?;
            let captchas = [captcha(&server).await?, captcha(&server).await?];
            fixtures(&file, &username, token, &keys, &group, captchas)?;
        } else {
            writeln!(std::io::stdout(), "{username} {token}")?;
        }
        Ok(())
    })
}

/// Whether the base URL names this machine.
fn local(base: &str) -> bool {
    let rest = base
        .strip_prefix("http://")
        .or_else(|| base.strip_prefix("https://"))
        .unwrap_or("");
    let host = rest.split('/').next().unwrap_or("");
    let host = host.rsplit_once(':').map_or(host, |(name, port)| {
        if port.chars().all(|c| c.is_ascii_digit()) {
            name
        } else {
            host
        }
    });
    matches!(host, "localhost" | "127.0.0.1" | "[::1]")
}
