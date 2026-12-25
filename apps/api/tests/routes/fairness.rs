use super::*;

#[test]
fn requests_and_streams_leave_room_for_another_account() {
    let limits = Limits::default();
    let user = Uuid::nil();
    let other = Uuid::from_u128(2);
    let answer = limits.enter(user, true, false).unwrap();
    assert!(limits.enter(user, true, false).is_none());
    let upload = limits.enter(user, false, true).unwrap();
    assert!(limits.enter(user, false, true).is_none());
    let sync = limits.enter(user, false, false).unwrap();
    assert!(limits.enter(user, false, false).is_none());
    assert!(limits.enter(other, true, false).is_some());
    drop((answer, upload, sync));
    assert!(limits.enter(user, true, false).is_some());
    assert!(limits.0.lock().unwrap().is_empty());
}
