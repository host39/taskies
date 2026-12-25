//! WebAssembly bindings to `taskies-tools` (`docs/mcp.md`, "Desktop"): the desktop app's MCP
//! server answers JSON-RPC with the same tools as the server, against the records on the
//! device. A module of its own, loaded only when AI apps are on. The typed wrapper is
//! `ts/tools.ts` (`@taskies/wasm/tools`).

use serde::Serialize;
use serde_json::Value;
use taskies_tools::rpc::{self, Access, Outcome, Step};
use taskies_tools::{Put, Record};
use wasm_bindgen::prelude::{JsError, JsValue, wasm_bindgen};

/// What one JSON-RPC message (or batch) produced: the answer to send (`null` for none) and the
/// writes to store.
#[derive(Serialize)]
struct Reply {
    reply: Option<Value>,
    puts: Vec<Put>,
}

fn write<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    let serializer = serde_wasm_bindgen::Serializer::json_compatible();
    value
        .serialize(&serializer)
        .map_err(|error| JsError::new(&error.to_string()))
}

/// Answers one message against `records`, so later calls in a batch see earlier writes.
fn one(
    message: Value,
    records: &mut Vec<Record>,
    now: i64,
    ids: &mut dyn FnMut() -> String,
    puts: &mut Vec<Put>,
) -> Option<Value> {
    match rpc::handle(message, Access::Full) {
        Step::Silent => None,
        Step::Answer(answer) => Some(answer),
        Step::Call(mut call) => {
            let arguments = std::mem::take(&mut call.arguments);
            let result = taskies_tools::call(records, &call.name, arguments, now, ids);
            let outcome = match result {
                Ok(Some((output, written))) => {
                    for put in &written {
                        let matched =
                            |record: &Record| record.kind == put.kind && record.id == put.id;
                        let joined = records
                            .iter()
                            .find(|record| matched(record))
                            .is_some_and(|record| record.joined);
                        records.retain(|record| !matched(record));
                        records.push(Record {
                            kind: put.kind.clone(),
                            id: put.id.clone(),
                            data: put.data.clone(),
                            joined,
                        });
                    }
                    puts.extend(written);
                    Outcome::Done(output)
                }
                Ok(None) => Outcome::Unknown,
                Err(error) => Outcome::from(Err(error)),
            };
            Some(rpc::answer(call, outcome))
        }
    }
}

/// Answers a JSON-RPC body (one message or a batch) from an MCP client. `records` are the
/// device's records (`{ kind, id, data }`), `now` the clock in milliseconds, and `ids` fresh
/// ids for anything a tool creates.
#[wasm_bindgen]
pub fn answer(
    body: &str,
    records: JsValue,
    now: f64,
    ids: Vec<String>,
) -> Result<JsValue, JsError> {
    let mut records: Vec<Record> = serde_wasm_bindgen::from_value(records)
        .map_err(|error| JsError::new(&error.to_string()))?;
    let mut fresh = ids.into_iter();
    let mut next = || fresh.next().unwrap_or_default();
    let mut puts = Vec::new();
    let now = now as i64;
    let reply = match serde_json::from_str::<Value>(body) {
        Err(_) => Some(rpc::unparsable()),
        Ok(Value::Array(batch)) => {
            let answers: Vec<Value> = batch
                .into_iter()
                .filter_map(|message| one(message, &mut records, now, &mut next, &mut puts))
                .collect();
            (!answers.is_empty()).then_some(Value::Array(answers))
        }
        Ok(message) => one(message, &mut records, now, &mut next, &mut puts),
    };
    write(&Reply { reply, puts })
}
