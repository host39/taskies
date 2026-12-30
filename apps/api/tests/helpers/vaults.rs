use axum::http::StatusCode;
use rsauth::opaque::generate_setup;
use rsauth::testing::Fakes;
use rsauth::vault::{
    Access, Caller, KeyRing, Keys, Operation, OsRandom, People, Planned, Sharing, new_id,
};
use serde_json::json;
use taskies_core::Vaults;
use taskies_core::domains::sync::repositories::JobRecords;
use taskies_core::testing::MemoryRecords;
use uuid::Uuid;

use crate::helpers::testing::{
    PASSWORD, call, create_managed_vault, create_vault, opaque_server, opaque_sign_up,
};
use crate::helpers::vaults::AuthVaults;

#[tokio::test]
async fn each_job_opens_only_its_requested_private_lists() {
    let (app, auth) = opaque_server(&Fakes::new(), &generate_setup(), None).await;
    let token = opaque_sign_up(&app, "owner", PASSWORD).await;
    let keys = create_managed_vault(&app, &token).await;
    let me = call(&app, "GET", "/api/auth/me", Some(&token), None).await;
    let account = me.body["data"]["id"].as_str().expect("owner");
    let user = Uuid::parse_str(account).expect("user");
    let state = call(&app, "GET", "/api/auth/sharing", Some(&token), None).await;
    let sharing: Sharing = serde_json::from_value(state.body["data"].clone()).expect("sharing");
    let (identity, trust) = sharing
        .open(&keys, account, 0, Access::Server)
        .expect("identity");
    let caller = Caller {
        identity: &identity,
        keys: &keys,
        access: Access::Server,
    };
    let list_group = |list| taskies_crypto::list_group(identity.account(), list);
    let private = list_group("private");
    let shared = list_group("shared");
    let other = list_group("other");
    let create = |group: &str| Operation::Create {
        group: group.to_owned(),
        parent: None,
    };
    let operations = [
        create(&private),
        create(&shared),
        create(&other),
        Operation::Share {
            group: shared.clone(),
            people: vec![],
            inside: vec![],
        },
    ];
    let Planned::Ready(plan) = KeyRing::new()
        .plan(
            &mut OsRandom,
            caller,
            (&trust, sharing.revision),
            &operations,
            &People::new(),
        )
        .expect("list keys")
    else {
        panic!("expected a change")
    };
    let saved = call(
        &app,
        "POST",
        "/api/v1/lists/keys",
        Some(&token),
        Some(json!({ "keys": plan.request(), "lists": ["private", "shared", "other"] })),
    )
    .await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    assert!(plan.group(&shared).expect("shared").header().is_some());

    let vaults = AuthVaults::new(auth);
    let records = MemoryRecords::default();
    let job_records = || JobRecords {
        repository: &records,
        groups: &[],
        shared: false,
    };
    for (wanted, groups) in [
        (
            &private,
            vec![
                private.clone(),
                shared,
                private.clone(),
                new_id(&mut OsRandom),
                "invalid".into(),
            ],
        ),
        (&other, vec![other.clone()]),
    ] {
        let expected = plan.group(wanted).expect("planned").keys().kid();
        let mut called = false;
        vaults
            .with_milestones(
                user,
                &groups,
                job_records(),
                Box::new(|account, _| {
                    called = true;
                    assert_eq!(account.keys.kid(), keys.kid());
                    assert_eq!(account.ring.groups().count(), 1);
                    let list = account
                        .ring
                        .writing(&account.keys, &account.trust, wanted)
                        .expect("private");
                    assert_eq!(list.kid(), expected);
                    Box::pin(async { Ok(()) })
                }),
            )
            .await
            .expect("job");
        assert!(called);
    }

    let token = opaque_sign_up(&app, "closed", PASSWORD).await;
    let closed = create_vault(&app, &token, &Keys::generate(&mut OsRandom)).await;
    let user = Uuid::parse_str(closed.account()).expect("device-only account");
    vaults
        .with_milestones(
            user,
            &[private],
            job_records(),
            Box::new(|_, _| panic!("device-only job ran")),
        )
        .await
        .expect("closed");
}
