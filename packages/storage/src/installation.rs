use std::io;

use bytes::Bytes;
use futures_util::TryStreamExt;
use taskies_core::{Blob, BlobKey, BlobStore, DomainError, DomainResult};
use uuid::Uuid;

pub async fn verify_installation(
    store: &dyn BlobStore,
    installation: Uuid,
    purpose: &str,
) -> DomainResult<()> {
    // The nil owner is reserved for installation identity and excluded from account sweeps.
    let key = BlobKey::new(Uuid::nil(), "taskies-storage-installation");
    let expected = Bytes::from(format!("{installation}:{purpose}"));
    if let Some(marker) = store.get(&key).await? {
        return verify(marker, &expected).await;
    }
    if store
        .users()
        .await?
        .into_iter()
        .any(|owner| !owner.is_nil())
    {
        return Err(DomainError::business_rule(
            "Existing storage has no installation marker. Verify the database and storage pairing.",
            "STORAGE_INSTALLATION_MISSING",
        ));
    }
    if store.put_if_absent(&key, expected.clone()).await? {
        return Ok(());
    }
    let marker = store.get(&key).await?.ok_or_else(mismatch)?;
    verify(marker, &expected).await
}

async fn verify(marker: Blob, expected: &[u8]) -> DomainResult<()> {
    if marker.size != expected.len() as u64 {
        return Err(mismatch());
    }
    let content = marker
        .body
        .try_fold(Vec::new(), |mut content, chunk| async move {
            if chunk.len() > expected.len() - content.len() {
                return Err(io::Error::other("unexpected installation marker size"));
            }
            content.extend_from_slice(&chunk);
            Ok(content)
        })
        .await
        .map_err(|error| DomainError::internal("storage.installation.read.failed", error))?;
    if content == expected {
        Ok(())
    } else {
        Err(mismatch())
    }
}

fn mismatch() -> DomainError {
    DomainError::business_rule(
        "Storage belongs to another installation or purpose. Verify the database and storage pairing.",
        "STORAGE_INSTALLATION_MISMATCH",
    )
}
