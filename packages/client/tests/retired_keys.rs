use futures_util::FutureExt;
use http::Method;
use rsauth::RETIRED_KEYS_PAGE;
use rsauth::vault::{
    Current, Header, Identity, KeyRing, Keys, RecoveryKey, Standing, State, Trust, new_id,
};
use serde_json::{Value, json};
use taskies_client::{Answer, Api, BridgeError, BridgeResult, Memory, sync};

struct Server {
    header: Header,
    first_page: Vec<Value>,
    following_page: Vec<Value>,
}

impl Api for Server {
    async fn send_as(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        _: Option<&Value>,
        _: &str,
    ) -> BridgeResult<Answer> {
        assert_eq!(method, Method::GET);
        assert_eq!(token, Some("session"));
        if path == "api/auth/vault" {
            return Ok(Answer {
                status: 200,
                body: json!({"data":self.header}),
            });
        }
        let page = if path == "api/auth/vault/retired" {
            &self.first_page
        } else {
            assert_eq!(
                path,
                format!("api/auth/vault/retired?after={RETIRED_KEYS_PAGE}")
            );
            &self.following_page
        };
        Ok(Answer {
            status: 200,
            body: json!({"items":page}),
        })
    }

    fn agent(&self) -> &str {
        "Taskies Client Test"
    }

    fn origin(&self) -> &str {
        "https://taskies.example"
    }

    fn now(&self) -> i64 {
        0
    }

    fn fill(&self, bytes: &mut [u8]) {
        random(bytes);
    }
}

fn random(bytes: &mut [u8]) {
    getrandom::fill(bytes).expect("random");
}

#[test]
fn newly_unlocked_device_checks_rotation_proof_beyond_first_page() {
    let old = Keys::generate(&mut random);
    let fresh = Keys::generate(&mut random);
    let identity =
        Identity::generate(&mut random, "01890a5d-ac96-774b-bcce-b302099a8057").expect("identity");
    let recovery = RecoveryKey::generate(&mut random);
    let slot = |keys: &Keys| {
        let id = new_id(&mut random);
        keys.recovery(&mut random, &id, "Recovery Key", &recovery)
            .expect("recovery slot")
    };
    let made = old
        .create(
            &mut random,
            &identity,
            vec![slot(&old)],
            None,
            i64::from(RETIRED_KEYS_PAGE) + 1,
        )
        .expect("vault");
    let header = Header {
        scheme: made.scheme,
        kid: made.kid,
        epoch: made.epoch,
        seal: made.seal,
        verifier: made.verifier,
        slots: made.slots,
    };
    let Standing::Ready(memory) =
        rsauth::vault::standing(Some(&old), &Memory::new(), Some(&header), &[]).expect("old vault")
    else {
        panic!("vault should be ready");
    };
    let (rotation, next) = fresh
        .rotate(
            &mut random,
            Current {
                keys: &old,
                header: &header,
                seen: memory.seen(),
            },
            vec![slot(&fresh)],
            State {
                identity: &identity,
                trust: &Trust::new(),
                revision: 1,
            },
            &KeyRing::new(),
            None,
        )
        .expect("rotation");
    let mut server = Server {
        header: next.clone(),
        first_page: (1..=RETIRED_KEYS_PAGE)
            .map(|epoch| json!({"kid": Keys::generate(&mut random).kid().to_string(), "epoch": epoch}))
            .collect(),
        following_page: vec![json!({
            "kid": header.kid,
            "epoch": header.epoch,
            "nextKid": next.kid,
            "seal": rotation.retired_seal,
            "wrap": rotation.retired_wrap,
        })],
    };
    let check = |server: &Server, memory: &Memory| {
        sync::follow(server, "session", Some(fresh.clone()), memory)
            .now_or_never()
            .expect("ready")
    };
    let (_, current_memory) = check(&server, &memory).expect("current key proved");
    server.following_page.clear();
    assert!(matches!(
        check(&server, &memory),
        Err(BridgeError::KeyChanged)
    ));
    server.following_page.clone_from(&server.first_page);
    assert!(matches!(
        check(&server, &memory),
        Err(BridgeError::Tampered)
    ));
    assert!(matches!(
        check(&server, &current_memory),
        Err(BridgeError::Tampered)
    ));
}
