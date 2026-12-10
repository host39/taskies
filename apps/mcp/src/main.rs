//! `taskies-mcp`: see the library docs and `docs/mcp.md`.

use std::process::ExitCode;

use taskies_mcp::commands::{self, Login, say};
use taskies_mcp::{Bridge, BridgeError, BridgeResult, Store};

const USAGE: &str = "\
taskies-mcp: Taskies tools for AI clients, with end-to-end encryption on this device.

Usage:
  taskies-mcp [--profile NAME] login --server URL [--username NAME] [--token] [--recovery]
  taskies-mcp [--profile NAME] unlock [--recovery] [--encryption-off]
  taskies-mcp [--profile NAME] lock
  taskies-mcp [--profile NAME] logout
  taskies-mcp [--profile NAME] status
  taskies-mcp [--profile NAME] config
  taskies-mcp [--profile NAME] serve      (what the AI client runs; the default)

login signs in with a password (or a pasted session token with --token) and unlocks the
account's key vault with its encryption passphrase (or a recovery key with --recovery).
The session and the data key are kept in the system's secret store; set
TASKIES_MCP_STORE=file to keep them in a private file instead. Once an account was
unlocked here, a server that reports no encryption is refused until you confirm with
--encryption-off (after turning encryption off in the Taskies app).";

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    // The server client passes its provider explicitly; this keeps any other TLS client on
    // aws-lc-rs with the hybrid post-quantum key exchange first. Fails only when one is installed.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("TASKIES_MCP_LOG")
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn")),
        )
        .init();
    match run(std::env::args().skip(1).collect()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            say(&error.to_string());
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
    let store = Store::open(&profile)?;
    let flag = |name: &str| rest.iter().any(|arg| arg == name);
    let value = |name: &str| {
        rest.iter()
            .position(|arg| arg == name)
            .and_then(|index| rest.get(index + 1))
            .cloned()
    };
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
