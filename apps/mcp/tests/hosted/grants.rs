use super::*;

#[test]
fn ending_a_family_cleans_up_its_entire_history() {
    let mut state = State::default();
    let grant = Grant {
        session: Zeroizing::new("test session".to_owned()),
        kid: String::new(),
        access: Access::Full,
        client: "test".into(),
        account: "alice".into(),
        vault: tokio::sync::Mutex::default(),
    };
    let id = [1; 32];
    let code = [2; 32];
    let rotated = [3; 32];
    state.grants.insert(
        id,
        Entry {
            grant: Arc::new(grant),
            used: Instant::now(),
            spent: vec![code, rotated],
        },
    );
    state.spent.insert(code, id);
    state.spent.insert(rotated, id);
    let _ = issue(&mut state, id);
    assert_eq!(state.reject_spent(&code).len(), 1);
    assert!(state.grants.is_empty() && state.access.is_empty() && state.refresh.is_empty());
    assert!(state.spent.is_empty());
}

pub(crate) fn waiting(account: &str) -> Approval {
    Approval {
        client: "test".into(),
        redirect: "https://client.example/callback".into(),
        challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM".into(),
        grant: Grant {
            session: Zeroizing::new(format!("session-{account}")),
            kid: String::new(),
            access: Access::Full,
            client: "test".into(),
            account: account.into(),
            vault: tokio::sync::Mutex::default(),
        },
    }
}

#[tokio::test(start_paused = true)]
async fn provider_approval_reclaims_expired_codes_without_password_sign_in() {
    let authority = Authority::default();
    for index in 0..CODES {
        authority
            .approve(waiting(&index.to_string()))
            .0
            .expect("room");
    }
    assert!(authority.approve(waiting("full")).0.is_err());
    tokio::time::advance(CODE_LIFETIME).await;
    let (code, ended) = authority.approve(waiting("provider"));
    redeem(&authority, &code.expect("room after expiry"));
    assert_eq!(ended.len(), CODES);
    assert!(authority.sweep().is_empty());
}

#[test]
fn waiting_codes_are_bounded_per_account() {
    let authority = Authority::default();
    for _ in 0..PER_ACCOUNT {
        authority.approve(waiting("alice")).0.expect("room");
    }
    assert!(authority.approve(waiting("alice")).0.is_err());
    authority
        .approve(waiting("bob"))
        .0
        .expect("another account");
}

pub(crate) fn connected(authority: &Authority, account: &str) -> Tokens {
    let code = authority.approve(waiting(account)).0.expect("room");
    redeem(authority, &code)
}

fn redeem(authority: &Authority, code: &str) -> Tokens {
    authority
        .exchange(
            code,
            "test",
            "https://client.example/callback",
            "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        )
        .0
        .expect("tokens")
}

#[tokio::test(start_paused = true)]
async fn refresh_rechecks_idle_time_after_the_session_check() {
    let authority = Authority::default();
    let tokens = connected(&authority, "alice");
    tokio::time::advance(IDLE - Duration::from_secs(1)).await;
    assert!(authority.holder(&tokens.refresh).is_ok());
    tokio::time::advance(Duration::from_secs(1)).await;
    let (result, ended) = authority.refresh(&tokens.refresh, "test");
    assert!(result.is_err());
    assert_eq!(ended.len(), 1);
    assert_eq!(authority.grants(), 0);
}

#[tokio::test(start_paused = true)]
async fn idle_connections_end_before_the_session_check() {
    let authority = Authority::default();
    let tokens = connected(&authority, "alice");
    tokio::time::advance(IDLE).await;
    let Err(ended) = authority.holder(&tokens.refresh) else {
        panic!("idle connection must end");
    };
    assert_eq!(ended.len(), 1);
    assert_eq!(authority.grants(), 0);
}

#[tokio::test(start_paused = true)]
async fn access_cannot_revive_an_idle_connection() {
    let authority = Authority::default();
    let tokens = connected(&authority, "alice");
    tokio::time::advance(IDLE).await;
    let Err(ended) = authority.grant(&tokens.access) else {
        panic!("idle connection must end");
    };
    assert_eq!(ended.len(), 1);
    assert_eq!(authority.grants(), 0);
}
