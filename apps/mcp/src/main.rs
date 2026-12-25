//! `taskies-mcp`: see the library docs and `docs/mcp.md`.

use std::process::ExitCode;

use taskies_mcp::commands::{self, Login, advice, say};
use taskies_mcp::{Bridge, BridgeError, BridgeResult, Store, http};

const USAGE: &str = "\
taskies-mcp: Taskies tools for AI clients, with end-to-end encryption.

Usage:
  taskies-mcp [--profile NAME] login --server URL [--username NAME] [--token] [--recovery]
  taskies-mcp [--profile NAME] unlock [--recovery] [--encryption-off]
  taskies-mcp [--profile NAME] lock
  taskies-mcp [--profile NAME] logout
  taskies-mcp [--profile NAME] status
  taskies-mcp [--profile NAME] config
  taskies-mcp [--profile NAME] serve      (what the AI client runs; the default)
  taskies-mcp http --server URL --url URL [--app-url URL] [--listen ADDRESS] [--allow-http]
                   [--origin ORIGIN]...

login signs in with a password (or a pasted session token with --token) and unlocks the
account's key vault with its encryption passphrase (or a recovery key with --recovery).
The session and the data key are kept in the system's secret store; set
TASKIES_MCP_STORE=file to keep them in a private file instead. Once an account was
unlocked here, a server that reports no encryption is refused until you confirm with
--encryption-off (after turning encryption off in the Taskies app).

http serves the tools over HTTP at POST /mcp for many people, each signed in through
this server's own OAuth sign-in page with their Taskies account (encrypted or not).
--url (TASKIES_MCP_URL) is the https:// address AI clients reach it at. It listens on
127.0.0.1:3100 by default (TASKIES_MCP_LISTEN) and reaches the API at --server
(TASKIES_MCP_SERVER). When that is an internal address, --app-url (TASKIES_MCP_APP_URL)
is the one people open Taskies at. --allow-http permits plain http:// to an API on a
private network (TASKIES_MCP_ALLOW_HTTP=true); --origin (or the comma-separated TASKIES_MCP_ORIGINS)
lists browser origins that may call /mcp.";

/// The default address of `taskies-mcp http`.
const LISTEN: &str = "127.0.0.1:3100";

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    // The server client passes its provider explicitly; this keeps any other TLS client on
    // aws-lc-rs with the hybrid post-quantum key exchange first. Fails only when one is installed.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let args: Vec<_> = std::env::args().skip(1).collect();
    let command = if args.first().is_some_and(|arg| arg == "--profile") {
        args.get(2)
    } else {
        args.first()
    };
    let default = if command.is_some_and(|arg| arg == "http") {
        "taskies_mcp=info,warn"
    } else {
        "warn"
    };
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("TASKIES_MCP_LOG")
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(default)),
        )
        .init();
    match run(args).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            say(&advice(&error));
            ExitCode::FAILURE
        }
    }
}

async fn run(args: Vec<String>) -> BridgeResult<()> {
    let mut args = args.into_iter().peekable();
    let mut profile = "default".to_owned();
    if args.peek().map(String::as_str) == Some("--profile") {
        args.next();
        profile = args
            .next()
            .ok_or_else(|| BridgeError::Usage("--profile needs a name.".into()))?;
    }
    let command = args.next().unwrap_or_else(|| "serve".into());
    let rest: Vec<String> = args.collect();
    let flag = |name: &str| rest.iter().any(|arg| arg == name);
    let value = |name: &str| {
        rest.iter()
            .position(|arg| arg == name)
            .and_then(|index| rest.get(index + 1))
            .cloned()
    };
    if command == "http" {
        // No profile: every request brings its own session.
        return http::serve(hosting(
            &rest,
            flag("--allow-http"),
            value("--server"),
            value("--app-url"),
            value("--url"),
            value("--listen"),
        )?)
        .await;
    }
    let store = Store::open(&profile)?;
    match command.as_str() {
        "serve" => Bridge::new(store).run().await,
        "login" => {
            let server = value("--server")
                .ok_or_else(|| BridgeError::Usage("login needs --server URL.".into()))?;
            let options = Login {
                server,
                username: value("--username"),
                token: flag("--token"),
                recovery: flag("--recovery"),
                off: flag("--encryption-off"),
            };
            commands::login(&store, &profile, options).await
        }
        "unlock" => commands::unlock(&store, flag("--recovery"), flag("--encryption-off")).await,
        "lock" => commands::lock(&store),
        "logout" => commands::logout(&store).await,
        "status" => commands::status(&store).await,
        "config" => {
            say(&commands::config(&profile));
            Ok(())
        }
        "help" | "--help" | "-h" => {
            say(USAGE);
            Ok(())
        }
        other => Err(BridgeError::Usage(format!(
            "Unknown command '{other}'.\n\n{USAGE}"
        ))),
    }
}

/// The options of `taskies-mcp http`: flags first, then the environment.
fn hosting(
    rest: &[String],
    allow: bool,
    server: Option<String>,
    app: Option<String>,
    url: Option<String>,
    listen: Option<String>,
) -> BridgeResult<http::Options> {
    let env = |name: &str| {
        std::env::var(name)
            .ok()
            .filter(|value| !value.trim().is_empty())
    };
    let server = server
        .or_else(|| env("TASKIES_MCP_SERVER"))
        .ok_or_else(|| {
            BridgeError::Usage("http needs --server URL (or TASKIES_MCP_SERVER).".into())
        })?;
    let url = url.or_else(|| env("TASKIES_MCP_URL")).ok_or_else(|| {
        BridgeError::Usage(
            "http needs --url with the address AI clients reach it at (or TASKIES_MCP_URL).".into(),
        )
    })?;
    let listen = listen
        .or_else(|| env("TASKIES_MCP_LISTEN"))
        .unwrap_or_else(|| LISTEN.to_owned());
    let listen = listen
        .parse()
        .map_err(|_| BridgeError::Usage(format!("'{listen}' is not an address and port.")))?;
    let mut origins: Vec<String> = rest
        .iter()
        .zip(rest.iter().skip(1))
        .filter(|(flag, _)| flag.as_str() == "--origin")
        .map(|(_, origin)| origin.clone())
        .collect();
    origins.extend(
        env("TASKIES_MCP_ORIGINS")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|origin| !origin.is_empty())
            .map(str::to_owned),
    );
    let proxies = env("TASKIES_MCP_TRUSTED_PROXIES")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            value.parse().map_err(|_| {
                BridgeError::Usage(
                    "Expected IP addresses or CIDR ranges in TASKIES_MCP_TRUSTED_PROXIES.".into(),
                )
            })
        })
        .collect::<BridgeResult<_>>()?;
    Ok(http::Options {
        proxies,
        listen,
        server,
        app: app.or_else(|| env("TASKIES_MCP_APP_URL")),
        url,
        plain: allow || env("TASKIES_MCP_ALLOW_HTTP").as_deref() == Some("true"),
        origins,
    })
}
