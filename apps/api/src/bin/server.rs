//! HTTP server, readiness probe, and one-shot operator commands.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::process::ExitCode;
use std::time::Duration;

use taskies_api::helpers::bootstrap::ApiContext;
use taskies_api::helpers::serve::{Limits, serve as serve_app};
use taskies_core::BoxError;
use taskies_database::operations::{migrate, restore, unlock};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

#[tokio::main]
async fn main() -> Result<ExitCode, BoxError> {
    let mut args = std::env::args_os().skip(1);
    match (args.next(), args.next(), args.next()) {
        (None, None, None) => Ok(run().await),
        (Some(command), None, None) if command == "migrate" => Ok(migrate::execute().await),
        (Some(command), None, None) if command == "after-restore" => {
            restore::execute().await?;
            Ok(ExitCode::SUCCESS)
        }
        (Some(command), None, None) if command == "health" => Ok(
            match tokio::time::timeout(Duration::from_secs(4), ready()).await {
                Ok(Ok(true)) => ExitCode::SUCCESS,
                _ => ExitCode::FAILURE,
            },
        ),
        (Some(command), Some(username), None) if command == "unlock" => {
            let username = username.to_str().ok_or("username must be UTF-8")?;
            unlock::execute(username).await?;
            Ok(ExitCode::SUCCESS)
        }
        _ => Err("usage: server [health | migrate | after-restore | unlock <username>]".into()),
    }
}

/// Check the running listener without starting a second server, opening a
/// database pool, reading its credentials or running migrations.
async fn ready() -> Result<bool, BoxError> {
    let port = std::env::var("PORT")
        .unwrap_or_else(|_| "3000".to_owned())
        .parse::<u16>()?;
    let host = std::env::var("HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let ip = match host.as_str() {
        "localhost" | "0.0.0.0" => IpAddr::V4(Ipv4Addr::LOCALHOST),
        "::" => IpAddr::V6(Ipv6Addr::LOCALHOST),
        host => host.parse::<IpAddr>()?,
    };
    let mut stream = TcpStream::connect((ip, port)).await?;
    stream
        .write_all(b"GET /health/ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await?;
    let mut status = String::new();
    BufReader::new(stream.take(128))
        .read_line(&mut status)
        .await?;
    Ok(status.starts_with("HTTP/1.1 200 ") || status.starts_with("HTTP/1.0 200 "))
}

async fn run() -> ExitCode {
    let context = match ApiContext::create().await {
        Ok(context) => context,
        Err(error) => {
            #[expect(
                clippy::print_stderr,
                reason = "the logger is not installed yet, so stderr is the only output"
            )]
            {
                eprintln!("api.server.start.failed {error}");
            }
            return ExitCode::FAILURE;
        }
    };

    match serve(context).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!(error = %error, "api.server.failed");
            ExitCode::FAILURE
        }
    }
}

async fn serve(context: ApiContext) -> Result<(), BoxError> {
    let host = context.config.host.clone();
    let port = context.config.port;
    let listener = TcpListener::bind((host.as_str(), port)).await?;
    tracing::info!(
        host,
        port,
        environment = %context.config.environment,
        "api.server.listening"
    );

    context.purge_hourly();
    context.renew_groups_on_schedule();
    context.clean_hourly();
    context.back_up_on_schedule();
    serve_app(listener, context.app.clone(), Limits::default(), shutdown()).await?;

    context.auth.drain(Duration::from_secs(10)).await;
    context.db.close().await;
    tracing::info!("api.server.stopped");
    Ok(())
}

/// Resolves on Ctrl+C or SIGTERM so in-flight requests can finish.
async fn shutdown() {
    let interrupt = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(error) => {
                tracing::warn!(error = %error, "api.server.signal.unavailable");
                std::future::pending::<()>().await;
            }
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = interrupt => tracing::info!(signal = "SIGINT", "api.server.shutdown"),
        () = terminate => tracing::info!(signal = "SIGTERM", "api.server.shutdown"),
    }
}
