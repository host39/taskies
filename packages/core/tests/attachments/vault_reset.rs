use super::*;
use crate::testing::e2ee::file;

#[tokio::test]
async fn only_old_unreferenced_attachments_of_the_reset_user_are_deleted() {
    let setup = setup();
    for (owner, id, modified) in [
        (user(1), "gone", 99),
        (user(1), "live", 99),
        (user(1), "same-millisecond", 100),
        (user(1), "new", 101),
        (user(2), "gone", 99),
    ] {
        setup.blobs.set_now(modified);
        setup
            .blobs
            .put(&BlobKey::new(owner, id), file(id, b"hello").into())
            .await
            .expect("stored");
    }
    push(&setup, user(1), "live", Some(record("live"))).await;
    for expected in [1, 0] {
        assert_eq!(
            setup
                .service
                .clean_before(user(1), 100)
                .await
                .expect("clean"),
            expected
        );
    }
    assert!(
        setup
            .blobs
            .get(&BlobKey::new(user(1), "gone"))
            .await
            .expect("get")
            .is_none()
    );
    assert_eq!(setup.blobs.count(), 4);
    assert!(setup.service.download(user(1), "live").await.is_ok());
}
