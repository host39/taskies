use super::*;

#[test]
fn ending_a_family_cleans_up_its_entire_history() {
    let mut state = State::default();
    let grant = Grant {
        session: Zeroizing::new("test session".to_owned()),
        kid: None,
        access: Access::Full,
        client: "test".into(),
        account: "alice".into(),
        cache: tokio::sync::Mutex::new(Cache::plain()),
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
