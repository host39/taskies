use super::*;

use axum::routing::get;
use taskies_client::Api;

#[test]
fn the_visitor_budget_is_independent_for_each_address() {
    let peer = |ip| Some(Extension(ConnectInfo(SocketAddr::from((ip, 4400)))));
    let mut headers = HeaderMap::new();
    headers.insert("x-forwarded-for", "192.0.2.7".parse().expect("address"));
    let proxy = [192, 0, 2, 1];
    let direct = visitor(peer(proxy), &headers, &[]);
    assert_eq!(direct, Some(IpAddr::from(proxy)));
    let trusted = ["192.0.2.1/32".parse().expect("range")];
    let forwarded = visitor(peer(proxy), &headers, &trusted);
    assert_eq!(forwarded, Some(IpAddr::from([192, 0, 2, 7])));

    // Check the accounting directly without requests or password attempts.
    let budget = attempts();
    assert_eq!(
        (0..100).filter(|_| budget.check(forwarded).is_ok()).count(),
        10
    );
    assert!(budget.check(direct).is_ok());
}

#[tokio::test]
async fn only_the_taskies_client_receives_the_visitor_address_and_pages_share_a_budget() {
    let server = Router::new().route(
        "/example",
        get(async |headers: HeaderMap| {
            if headers.contains_key("x-forwarded-for") {
                assert_eq!(headers["x-forwarded-for"], "192.0.2.7");
                "true"
            } else {
                "false"
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let url = format!("http://{}", socket.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(socket, server).await });
    let visitor = Server::new(&url)
        .expect("loopback")
        .for_visitor(Some(IpAddr::from([192, 0, 2, 7])));
    let provider = Url::parse(&format!("{url}/example")).expect("url");
    assert_eq!(
        visitor.fetch(&provider, None).await.expect("provider").body,
        false
    );
    let limited = visitor.bounded(7);
    let page = async || {
        limited
            .send(hyper::Method::GET, "example", None, None)
            .await
    };
    assert_eq!(page().await.expect("first page").body, true);
    assert!(
        matches!(page().await, Err(BridgeError::Refused(_))),
        "two four-byte pages exceed seven bytes"
    );
}

#[test]
fn dropping_a_tool_releases_records_and_restarts_the_cursor() {
    let mut cache = Cache::plain();
    cache.pull(&json!({"cursor": 2, "pull": [
        {"kind":"labels","id":"l1","seq":2,"data":{"id":"l1","name":"Travel","createdAt":1,"updatedAt":1}}
    ]})).expect("pull");
    assert_eq!(cache.records().len(), 1);
    drop(ActiveRecords(&mut cache));
    assert!(cache.records().is_empty());
    assert_eq!(cache.cursor, 0);
}

#[tokio::test(start_paused = true)]
async fn quiet_server_signs_out_expired_codes_and_idle_grants() {
    use crate::oauth::grant_tests::{connected, waiting};

    let (sent, mut logouts) = tokio::sync::mpsc::unbounded_channel();
    let api = Router::new().route(
        "/api/auth/logout",
        post(move |headers: HeaderMap| async move {
            sent.send(headers[AUTHORIZATION].clone()).expect("receiver");
            Json(json!({}))
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let url = format!("http://{}", socket.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(socket, api).await });
    let hosted =
        Hosted::new(Server::new(&url).expect("loopback"), &url, vec![], vec![]).expect("hosted");
    let tokens = connected(&hosted.authority);
    hosted.authority.approve(waiting("bob")).0.expect("room");
    tokio::task::yield_now().await;

    // Move the monotonic clock forward, then let loopback I/O run in real time.
    for (seconds, session) in [
        (60, "Bearer session-bob"),
        (30 * 24 * 60 * 60, "Bearer session-alice"),
    ] {
        tokio::time::advance(Duration::from_secs(seconds)).await;
        tokio::time::resume();
        let logout = tokio::time::timeout(Duration::from_secs(5), logouts.recv())
            .await
            .expect("timely logout")
            .expect("session");
        assert_eq!(logout, session);
        tokio::time::pause();
    }
    assert_eq!(hosted.authority.grants(), 0);
    assert!(hosted.authority.refresh(&tokens.refresh, "test").0.is_err());
}
