use std::{net::SocketAddr, sync::Arc, time::Duration};

use axum::{Router, extract::ConnectInfo};
use taskies_http::{Limits, serve};
use tokio::net::TcpListener;

use axum::routing::get;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::oneshot;

async fn start(limits: Limits) -> (SocketAddr, oneshot::Sender<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let app = Router::new().route(
        "/",
        get(|ConnectInfo(peer): ConnectInfo<SocketAddr>| async move { peer.ip().to_string() }),
    );
    let (stop, stopped) = oneshot::channel();
    tokio::spawn(serve(listener, app, limits, async {
        let _ = stopped.await;
    }));
    (address, stop)
}

async fn get_root(address: SocketAddr) -> String {
    let mut stream = TcpStream::connect(address).await.expect("connect");
    stream
        .write_all(b"GET / HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n")
        .await
        .expect("write");
    let mut response = String::new();
    stream.read_to_string(&mut response).await.expect("read");
    response
}

#[tokio::test]
async fn answers_requests_with_their_peer_known() {
    let (address, _stop) = start(Limits::default()).await;
    let response = get_root(address).await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(response.ends_with("127.0.0.1"), "{response}");
}

#[tokio::test]
async fn closes_a_connection_whose_headers_never_finish() {
    let limits = Limits {
        header_read: Duration::from_millis(200),
        ..Limits::default()
    };
    let (address, _stop) = start(limits).await;
    let mut slow = TcpStream::connect(address).await.expect("connect");
    slow.write_all(b"GET / HTTP/1.1\r\nHost: te")
        .await
        .expect("write");

    let mut rest = Vec::new();
    let read = tokio::time::timeout(Duration::from_secs(5), slow.read_to_end(&mut rest)).await;
    assert!(read.is_ok(), "the server kept the slow connection open");
    assert!(get_root(address).await.starts_with("HTTP/1.1 200"));
}

#[tokio::test]
async fn stops_while_a_request_never_finishes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let (entered, running) = oneshot::channel();
    let entered = Arc::new(std::sync::Mutex::new(Some(entered)));
    let app = Router::new().route(
        "/",
        get(move || async move {
            if let Some(entered) = entered.lock().expect("lock").take() {
                let _ = entered.send(());
            }
            std::future::pending::<()>().await;
        }),
    );
    let (stop, stopped) = oneshot::channel::<()>();
    let limits = Limits {
        shutdown: Duration::from_millis(200),
        ..Limits::default()
    };
    let server = tokio::spawn(serve(listener, app, limits, async {
        let _ = stopped.await;
    }));

    let request = tokio::spawn(get_root(address));
    running.await.expect("the request reached its handler");
    stop.send(()).expect("server is running");

    tokio::time::timeout(Duration::from_secs(5), server)
        .await
        .expect("the server kept waiting for the request")
        .expect("task")
        .expect("served");
    assert_eq!(request.await.expect("task"), "");
}

#[tokio::test]
async fn waits_for_a_free_slot_when_full() {
    let limits = Limits {
        connections: 1,
        ..Limits::default()
    };
    let (address, _stop) = start(limits).await;
    let held = TcpStream::connect(address).await.expect("connect");
    // Give the server time to accept the held connection and take the only slot.
    tokio::time::sleep(Duration::from_millis(100)).await;

    let waiting = tokio::spawn(get_root(address));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        !waiting.is_finished(),
        "a second connection was served while full"
    );

    drop(held);
    let response = tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .expect("served once the slot is free")
        .expect("task");
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
}
