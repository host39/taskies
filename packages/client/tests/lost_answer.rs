use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use futures_util::FutureExt;
use http::Method;
use rsauth::vault::{Access, Keys};
use serde_json::{Value, json};
use taskies_client::{
    Answer, Api, BridgeError, BridgeResult,
    records::{self, Cache},
    sync,
};
use taskies_crypto::{Part, Shared, seal_part};
use taskies_domain::sync::{Kind, split};
use taskies_tools::rpc::{Call, Outcome};

mod support;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Fault {
    LostReply,
    MissingReceipt,
    MalformedCursor,
    MalformedPull,
    MalformedReadback,
    GatewayError,
    HandlerTimeout,
    NoReadback,
    NoWrite,
    PartialWrite,
    ReplacedByTombstone,
}

/// Uses the usual list key rounds and a record table behind the sync endpoint.
struct Server {
    keys: support::Server,
    rows: Mutex<Vec<Value>>,
    shares: Value,
    fault: Fault,
    pushes: AtomicUsize,
    readbacks: AtomicUsize,
}

impl Api for Server {
    async fn send_as(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<&Value>,
        agent: &str,
    ) -> BridgeResult<Answer> {
        if path != "api/v1/sync" {
            return self.keys.send_as(method, path, token, body, agent).await;
        }
        let body = body.expect("body");
        let since = body["cursor"].as_i64().unwrap_or_default();
        let pushes = body["push"]
            .as_array()
            .map_or(&[] as &[Value], Vec::as_slice);
        let mut rows = self.rows.lock().expect("rows");
        if pushes.is_empty() {
            if self.pushes.load(Ordering::Relaxed) != 0 {
                self.readbacks.fetch_add(1, Ordering::Relaxed);
                if self.fault == Fault::NoReadback {
                    return Err(BridgeError::Network("readback unavailable".into()));
                }
            }
            let pull: Vec<_> = rows
                .iter()
                .filter(|row| row["seq"].as_i64().is_some_and(|seq| seq > since))
                .collect();
            let cursor = if self.fault == Fault::MalformedReadback && since != 0 {
                json!("invalid")
            } else {
                json!(rows.len())
            };
            return Ok(Answer {
                status: 200,
                body: json!({"pull":pull,"shares":self.shares,"cursor":cursor,"more":false}),
            });
        }
        let first = self.pushes.fetch_add(1, Ordering::Relaxed) == 0;
        let count = match (first, self.fault) {
            (true, Fault::NoWrite) => 0,
            (true, Fault::PartialWrite) => 1,
            _ => pushes.len(),
        };
        let mut accepted = Vec::new();
        for change in pushes.iter().take(count) {
            let seq = rows.len() + 1;
            let data = if first && self.fault == Fault::ReplacedByTombstone {
                Value::Null
            } else {
                change["data"].clone()
            };
            rows.push(json!({"kind":change["kind"],"id":change["id"],"data":data,"seq":seq}));
            accepted.push(json!({"kind":change["kind"],"id":change["id"],"seq":seq}));
        }
        match (first, self.fault) {
            (true, Fault::MissingReceipt) => Ok(Answer {
                status: 200,
                body: json!({"cursor":rows.len()}),
            }),
            (true, Fault::MalformedCursor) => Ok(Answer {
                status: 200,
                body: json!({"accepted":accepted,"cursor":"invalid","pull":[],"more":false}),
            }),
            (true, Fault::MalformedPull) => Ok(Answer {
                status: 200,
                body: json!({"accepted":accepted,"cursor":rows.len(),"pull":"invalid","more":false}),
            }),
            (true, Fault::GatewayError | Fault::HandlerTimeout) => Ok(Answer {
                status: if self.fault == Fault::GatewayError {
                    503
                } else {
                    408
                },
                body: Value::Null,
            }),
            (true, _) => Err(BridgeError::Network("the connection was closed".into())),
            (false, _) => Ok(Answer {
                status: 200,
                body: json!({"accepted":accepted,"cursor":rows.len(),"more":false}),
            }),
        }
    }

    fn agent(&self) -> &str {
        "test"
    }
    fn origin(&self) -> &str {
        "https://tasks.example.com"
    }
    fn now(&self) -> i64 {
        1_800_000_000_000
    }
    fn fill(&self, bytes: &mut [u8]) {
        support::random(bytes);
    }
}

fn fixture(fault: Fault, joined: bool) -> (Server, Cache) {
    let keys = Keys::generate(&mut support::random);
    let mut rounds = support::Server::new(keys.clone());
    let group = if joined {
        rounds.join("home")
    } else {
        rounds.create("home", false)
    };
    let project = json!({"id":"home","name":"Home","createdAt":1,"updatedAt":1});
    let mut parts = split(Kind::Projects, &project).expect("split");
    parts.own.insert("group".into(), json!(group.id));
    let part = |keys: &Keys, part, data: &Value| {
        seal_part(keys, &mut support::random, part, "projects", "home", data).expect("seal")
    };
    let sealed = json!(Shared {
        list: "home".into(),
        group: group.id.clone(),
        shared: part(&group.keys, Part::Shared, &parts.shared),
        own: (!joined).then(|| part(&keys, Part::Own, &Value::Object(parts.own))),
    });
    let shares = if joined {
        json!([{"id":"home","role":"editor","owner":support::OWNER,"group":group.id}])
    } else {
        json!([])
    };
    let mut cache = Cache::sealed(keys, Vec::new(), Access::Server);
    rounds.read(&mut cache).expect("list keys");
    let server = Server {
        keys: rounds,
        rows: Mutex::new(vec![
            json!({"kind":"projects","id":"home","data":sealed,"seq":1}),
        ]),
        shares,
        fault,
        pushes: AtomicUsize::new(0),
        readbacks: AtomicUsize::new(0),
    };
    (server, cache)
}

fn call(server: &Server, cache: &mut Cache, labels: &[&str]) -> BridgeResult<Outcome> {
    let call = Call {
        id: json!(1),
        name: "add_task".into(),
        arguments: json!({"text":"Pay the rent","projectId":"home","labels":labels}),
        resource: None,
    };
    sync::run(server, "token", cache, &call)
        .now_or_never()
        .expect("ready")
}

#[test]
fn a_tool_call_whose_answer_was_lost_does_not_make_a_second_task() {
    for fault in [
        Fault::LostReply,
        Fault::MissingReceipt,
        Fault::MalformedCursor,
        Fault::MalformedPull,
        Fault::GatewayError,
        Fault::HandlerTimeout,
    ] {
        for joined in [false, true] {
            let (server, mut cache) = fixture(fault, joined);
            let first = call(&server, &mut cache, &[]);
            assert!(matches!(first, Ok(Outcome::Done(_))), "{first:?}");
            assert_eq!(server.pushes.load(Ordering::Relaxed), 1);
            assert_eq!(server.readbacks.load(Ordering::Relaxed), 1);
            let rows = server.rows.lock().expect("rows");
            let tasks = rows.iter().filter(|row| row["kind"] == "tasks").count();
            assert_eq!(tasks, 1, "tasks on the server");
        }
    }
}

#[test]
fn warns_when_readback_cannot_confirm_every_submitted_record() {
    for (fault, labels, recorded) in [
        (Fault::NoReadback, &[][..], 1),
        (Fault::MalformedReadback, &[][..], 1),
        (Fault::NoWrite, &[][..], 0),
        (Fault::PartialWrite, &["Payment"][..], 1),
        (Fault::ReplacedByTombstone, &[][..], 1),
    ] {
        let (server, mut cache) = fixture(fault, false);
        let error = call(&server, &mut cache, labels).expect_err("writes are unconfirmed");
        assert!(matches!(error, BridgeError::WriteUnconfirmed), "{error}");
        assert!(error.to_string().contains("Read the affected records"));
        assert_eq!(server.pushes.load(Ordering::Relaxed), 1);
        assert_eq!(server.readbacks.load(Ordering::Relaxed), 1);
        assert_eq!(server.rows.lock().expect("rows").len(), 1 + recorded);
    }
}
