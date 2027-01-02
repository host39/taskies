use std::sync::Mutex;

use futures_util::FutureExt;
use http::Method;
use rsauth::vault::{Access, Keys};
use serde_json::{Value, json};
use taskies_tools::Put;

use crate::api::{Answer, Api};
use crate::error::BridgeResult;
use crate::records::Cache;
use crate::sync::push;

#[derive(Default)]
struct Server {
    seen: Mutex<Vec<(usize, Vec<String>)>>,
}

impl Api for Server {
    async fn send_as(
        &self,
        method: Method,
        path: &str,
        _token: Option<&str>,
        body: Option<&Value>,
        _agent: &str,
    ) -> BridgeResult<Answer> {
        assert_eq!(method, Method::POST);
        assert_eq!(path, "api/v1/sync");
        let body = body.expect("sync body");
        let bytes = serde_json::to_vec(body).expect("JSON").len();
        if bytes > 16 * 1024 * 1024 {
            return Ok(Answer {
                status: 413,
                body: Value::Null,
            });
        }
        let rows = body["push"].as_array().expect("push");
        let ids = rows
            .iter()
            .map(|row| row["id"].as_str().expect("id").to_owned())
            .collect();
        let mut seen = self.seen.lock().expect("requests");
        seen.push((bytes, ids));
        let cursor = seen.len();
        let accepted: Vec<_> = rows
            .iter()
            .map(|row| json!({"kind": row["kind"], "id": row["id"], "seq": cursor * 500}))
            .collect();
        Ok(Answer {
            status: 200,
            body: json!({"cursor": cursor * 500, "accepted": accepted}),
        })
    }

    fn agent(&self) -> &str {
        "Test"
    }
    fn origin(&self) -> &str {
        "https://taskies.example"
    }
    fn now(&self) -> i64 {
        4
    }
    fn fill(&self, bytes: &mut [u8]) {
        getrandom::fill(bytes).expect("random");
    }
}

#[test]
fn sends_large_writes_in_accepted_batches() {
    let server = Server::default();
    let keys = Keys::generate(&mut |bytes: &mut [u8]| server.fill(bytes));
    let mut cache = Cache::sealed(keys, vec![], Access::Server);
    let notes = "日".repeat(25_000);
    let puts: Vec<_> = (0..180)
        .map(|index| {
            let id = format!("large-{index}");
            Put {
                kind: "tasks".into(),
                data: Some(json!({
                    "id": id, "title": "Large", "projectId": "inbox", "notes": notes,
                    "createdAt": 1, "updatedAt": 4
                })),
                id,
                updated_at: 4,
            }
        })
        .collect();
    let refused = push(&server, "token", &mut cache, &puts)
        .now_or_never()
        .expect("synchronous test server")
        .expect("all pushes fit");
    assert!(refused.is_empty());
    let seen = server.seen.lock().expect("requests");
    assert!(seen.len() > 1);
    assert!(seen.iter().map(|(bytes, _)| bytes).sum::<usize>() > 16 * 1024 * 1024);
    assert_eq!(
        seen.iter().flat_map(|(_, ids)| ids).collect::<Vec<_>>(),
        puts.iter().map(|put| &put.id).collect::<Vec<_>>(),
    );
    assert_eq!(cache.records().len(), puts.len());
}
