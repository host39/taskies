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

#[test]
fn visitor_uses_the_address_appended_to_a_non_ascii_forwarding_line() {
    let proxy = SocketAddr::from(([192, 0, 2, 1], 4400));
    let peer = Some(Extension(ConnectInfo(proxy)));
    let trusted = ["192.0.2.1/32".parse().expect("range")];
    let mut headers = HeaderMap::new();
    headers.append("x-forwarded-for", "198.51.100.4".parse().expect("address"));
    headers.append(
        "x-forwarded-for",
        HeaderValue::from_bytes(b"\xe9, 192.0.2.7").expect("header"),
    );
    assert_eq!(
        visitor(peer, &headers, &trusted),
        Some(IpAddr::from([192, 0, 2, 7]))
    );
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

#[tokio::test]
async fn dropping_a_tool_releases_records_and_restarts_the_cursor() {
    use rsauth::vault::{Access, Identity, Keys, Trust, new_id};

    let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
    let keys = Keys::generate(&mut random);
    let kid = keys.kid().to_string();
    let owner = new_id(&mut random);
    let identity = Identity::generate(&mut random, &owner).expect("identity");
    let mut sharing = json!(
        identity
            .save(&mut random, &keys, &Trust::new(), 2)
            .expect("save")
    );
    sharing
        .as_object_mut()
        .expect("saved state")
        .remove("proof");
    sharing["revision"] = json!(3);
    let page = json!({"history":new_id(&mut random),"kid":kid,
        "position":7,"revision":3,"groups":[],"gone":[],"more":false});
    let (sent, mut reads) = tokio::sync::mpsc::unbounded_channel();
    let api = Router::new()
        .route(
            "/api/auth/me",
            get(move || async move { Json(json!({"data":{"id":owner}})) }),
        )
        .route(
            "/api/auth/sharing",
            get(move || async move { Json(json!({"data":sharing})) }),
        )
        .route(
            "/api/auth/sharing/groups",
            get(
                move |Query(query): Query<HashMap<String, i64>>| async move {
                    sent.send(query["since"]).expect("reader");
                    Json(json!({"data":page}))
                },
            ),
        );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let url = format!("http://{}", socket.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(socket, api).await });
    let server = Server::new(&url).expect("loopback");
    let mut cache = Cache::sealed(keys, vec![], Access::Server);
    cache
        .read_keys(&server, "token")
        .await
        .expect("first round");
    assert_eq!(reads.try_recv().expect("first position"), 0);
    cache.read_keys(&server, "token").await.expect("next round");
    assert_eq!(reads.try_recv().expect("retained position"), 7);
    let label = taskies_tools::Put {
        kind: "labels".into(),
        id: "l1".into(),
        updated_at: 1,
        data: Some(json!({"id":"l1","name":"Travel","createdAt":1,"updatedAt":1})),
    };
    let changes = cache.changes(&[label], &mut random).expect("seal");
    cache
        .pull(&json!({"cursor":2,"pull":changes}))
        .expect("pull");
    assert_eq!(cache.records().len(), 1);
    let mut bindings = Bindings::default();
    drop(ActiveRecords(&mut cache, &mut bindings));
    assert!(cache.records().is_empty());
    assert_eq!(cache.cursor, 0);
    assert!(cache.sharing.is_none());
    cache.swap_bindings(&mut bindings);
    let seen = cache.sharing.as_ref().expect("remembered revision");
    assert_eq!(seen.kid, kid);
    assert_eq!(seen.revision, 3);
    cache
        .read_keys(&server, "token")
        .await
        .expect("new tool round");
    assert_eq!(reads.try_recv().expect("fresh position"), 0);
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
    let tokens = connected(&hosted.authority, "alice");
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

#[tokio::test]
async fn accounts_take_turns_and_hold_a_bounded_number_of_requests() {
    use crate::oauth::grant_tests::connected;

    // The API notes whose tool asks for the vault and answers when the test lets it.
    let (sent, mut asked) = tokio::sync::mpsc::unbounded_channel();
    let answers = Arc::new(Semaphore::new(0));
    let gate = answers.clone();
    let api = Router::new().route(
        "/api/auth/vault",
        get(move |headers: HeaderMap| async move {
            sent.send(headers[AUTHORIZATION].clone()).expect("receiver");
            gate.acquire().await.expect("open").forget();
            StatusCode::SERVICE_UNAVAILABLE
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let url = format!("http://{}", socket.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(socket, api).await });
    let hosted =
        Hosted::new(Server::new(&url).expect("loopback"), &url, vec![], vec![]).expect("hosted");
    let [alice, other, bob] =
        ["alice", "alice", "bob"].map(|account| connected(&hosted.authority, account).access);
    let call = |token: &str| {
        let mut headers = HeaderMap::new();
        let bearer = format!("Bearer {token}").parse().expect("header");
        headers.insert(AUTHORIZATION, bearer);
        let body = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "list_projects", "arguments": {}}});
        mcp(State(hosted.clone()), headers, body.to_string().into())
    };
    let mut next = async || {
        tokio::time::timeout(Duration::from_secs(5), asked.recv())
            .await
            .expect("a tool runs")
            .expect("session")
    };

    let mut open = tokio::task::JoinSet::new();
    open.spawn(call(&alice));
    assert_eq!(next().await, "Bearer session-alice");
    for _ in 1..16 {
        open.spawn(call(&other));
    }
    tokio::task::yield_now().await;
    let refused = tokio::time::timeout(Duration::from_secs(5), call(&alice))
        .await
        .expect("an answer at once");
    assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);

    open.spawn(call(&bob));
    tokio::task::yield_now().await;
    answers.add_permits(1);
    assert_eq!(next().await, "Bearer session-bob");
    answers.add_permits(1);
    assert_eq!(next().await, "Bearer session-alice");

    answers.add_permits(16);
    while let Some(answer) = open.join_next().await {
        assert_eq!(answer.expect("call").status(), StatusCode::OK);
    }
    assert_eq!(call(&alice).await.status(), StatusCode::OK);
}
