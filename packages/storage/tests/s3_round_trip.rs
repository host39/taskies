#![cfg(feature = "s3")]

use bytes::Bytes;
use futures_util::StreamExt;
use taskies_core::BlobKey;
use taskies_storage::{BlobStore, S3Blobs, S3Config, verify_installation};
use uuid::Uuid;

fn fixture(name: &str) -> String {
    std::env::var(name)
        .unwrap_or_else(|_| panic!("{name} is required for the disposable S3 fixture"))
}

#[tokio::test]
#[ignore = "requires the disposable S3 fixture in tests/run-s3.sh"]
async fn round_trip_on_s3() {
    let config = S3Config {
        endpoint: fixture("S3_TEST_ENDPOINT"),
        region: "us-east-1".to_owned(),
        bucket: fixture("S3_TEST_BUCKET"),
        access_key_id: fixture("S3_TEST_ACCESS_KEY_ID"),
        secret_access_key: fixture("S3_TEST_SECRET_ACCESS_KEY"),
        path_style: true,
    };
    let blobs = S3Blobs::new(&config).expect("S3 test client");
    let installation = Uuid::new_v4();
    verify_installation(&blobs, installation, "attachments")
        .await
        .expect("bind empty bucket");
    verify_installation(&blobs, installation, "attachments")
        .await
        .expect("same installation");
    assert_eq!(
        verify_installation(&blobs, Uuid::new_v4(), "attachments")
            .await
            .expect_err("wrong installation")
            .code(),
        "STORAGE_INSTALLATION_MISMATCH"
    );
    let user = Uuid::new_v4();
    let key = BlobKey::new(user, "a1");
    assert!(blobs.get(&key).await.expect("get").is_none());
    assert!(!blobs.delete(&key).await.expect("delete"));
    assert!(
        blobs
            .put_if_absent(&key, Bytes::from_static(b"first"))
            .await
            .expect("first create")
    );
    assert!(
        !blobs
            .put_if_absent(&key, Bytes::from_static(b"second"))
            .await
            .expect("collision")
    );
    assert_eq!(
        blobs
            .get(&key)
            .await
            .expect("get")
            .expect("first intact")
            .size,
        5
    );

    let large: Vec<u8> = (0..300_000_u32).map(|index| (index % 251) as u8).collect();
    blobs
        .put(&key, Bytes::from(large.clone()))
        .await
        .expect("put");
    let blob = blobs.get(&key).await.expect("get").expect("found");
    assert_eq!(blob.size, large.len() as u64);
    let mut read = Vec::new();
    let mut body = blob.body;
    while let Some(chunk) = body.next().await {
        read.extend_from_slice(&chunk.expect("chunk"));
    }
    assert_eq!(read, large);

    blobs
        .put(&key, Bytes::from_static(b"new"))
        .await
        .expect("replace");
    let other = BlobKey::new(user, "a2");
    blobs
        .put(&other, Bytes::from_static(b"x"))
        .await
        .expect("put");
    let mut listed = blobs.list(user).await.expect("list");
    listed.sort_by(|left, right| left.key.name().cmp(right.key.name()));
    let mut expected = vec![(key.clone(), 3), (other.clone(), 1)];
    expected.sort_by(|left, right| left.0.name().cmp(right.0.name()));
    assert_eq!(
        listed
            .iter()
            .map(|stored| (stored.key.clone(), stored.size))
            .collect::<Vec<_>>(),
        expected
    );
    assert!(listed.iter().all(|stored| stored.modified > 0));
    assert!(blobs.users().await.expect("users").contains(&user));
    assert!(blobs.list(Uuid::new_v4()).await.expect("list").is_empty());

    assert!(blobs.delete(&key).await.expect("delete"));
    assert!(blobs.delete(&other).await.expect("delete"));
    assert!(blobs.get(&key).await.expect("get").is_none());
    assert!(!blobs.users().await.expect("users").contains(&user));

    let mut wrong = config.clone();
    wrong.secret_access_key = "wrong-secret".to_owned();
    let error = S3Blobs::new(&wrong)
        .expect("client")
        .put(&key, Bytes::from_static(b"x"))
        .await
        .expect_err("refused")
        .to_string();
    assert!(!error.contains("X-Amz-Signature"), "{error}");
    assert!(!error.contains(&config.access_key_id), "{error}");
    for file in blobs.list(Uuid::nil()).await.expect("installation marker") {
        assert!(
            blobs
                .delete(&file.key)
                .await
                .expect("clean isolated marker")
        );
    }
}
