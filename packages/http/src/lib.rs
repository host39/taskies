//! The HTTP server: the axum app on hyper's HTTP/1 connections, with the limits `axum::serve`
//! leaves out. Without a timer, hyper never closes a client that sends its request headers slowly
//! or not at all, and nothing caps the number of open connections.
//!
//! Each application sets its own request body and handler deadlines.

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::Request;
use hyper::body::Incoming;
use hyper::server::conn::http1::Builder;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::server::graceful::GracefulShutdown;
use hyper_util::service::TowerToHyperService;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tower::ServiceExt;

/// Connection limits of [`serve`].
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Time a client has to send a request's headers, on a new connection and between requests
    /// on a kept-alive one.
    pub header_read: Duration,
    /// Open connections at once. Accepting waits while the server is full.
    pub connections: usize,
    /// Time open requests have to finish once the server is asked to stop.
    pub shutdown: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            header_read: Duration::from_secs(10),
            connections: 1024,
            // Below the 10 seconds `docker stop` waits before it kills the process.
            shutdown: Duration::from_secs(8),
        }
    }
}

/// Serves `app` on `listener` until `shutdown` resolves, then gives open requests
/// [`Limits::shutdown`] to finish and drops the rest, so a stream or a slow client cannot keep
/// the process alive.
///
/// Each request carries its peer as `ConnectInfo<SocketAddr>`, which rsauth's limits per address
/// read.
pub async fn serve(
    listener: TcpListener,
    app: Router,
    limits: Limits,
    shutdown: impl Future<Output = ()>,
) -> io::Result<()> {
    let mut builder = Builder::new();
    builder
        .timer(TokioTimer::new())
        .header_read_timeout(limits.header_read);
    let slots = Arc::new(Semaphore::new(limits.connections));
    let graceful = GracefulShutdown::new();
    let mut connections = JoinSet::new();
    tokio::pin!(shutdown);

    loop {
        let slot = tokio::select! {
            slot = Arc::clone(&slots).acquire_owned() => slot.map_err(io::Error::other)?,
            () = &mut shutdown => break,
        };
        let (stream, peer) = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(accepted) => accepted,
                Err(error) => {
                    // Usually out of file descriptors: wait instead of spinning on the error.
                    tracing::warn!(error = %error, "http.server.accept.failed");
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    continue;
                }
            },
            () = &mut shutdown => break,
        };
        let service = app.clone().map_request(move |request: Request<Incoming>| {
            let mut request = request.map(Body::new);
            request
                .extensions_mut()
                .insert(ConnectInfo::<SocketAddr>(peer));
            request
        });
        let service = TowerToHyperService::new(service);
        let connection = graceful.watch(builder.serve_connection(TokioIo::new(stream), service));
        // The set keeps finished tasks until they are joined.
        while connections.try_join_next().is_some() {}
        connections.spawn(async move {
            if let Err(error) = connection.await {
                tracing::debug!(error = %error, "http.server.connection.closed");
            }
            drop(slot);
        });
    }

    drop(listener);
    drain(graceful, connections, limits.shutdown).await;
    Ok(())
}

async fn drain(graceful: GracefulShutdown, mut connections: JoinSet<()>, wait: Duration) {
    if tokio::time::timeout(wait, graceful.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("http.server.shutdown.requests-dropped");
        connections.shutdown().await;
    }
}
