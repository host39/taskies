//! An in-memory API for key rounds, shared by the client tests.
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use futures_util::FutureExt;
use http::Method;
use rsauth::vault::{
    Access, Caller, Changed, GroupEdit, GroupPage, GroupState, Identity, KeyRing, Keys, Operation,
    PastKey, People, Person, Planned, Trust, new_id,
};
use serde_json::{Value, json};

use crate::{Answer, Api, BridgeError, BridgeResult, records::Cache};

const ACCOUNT: &str = "01890a5d-ac96-774b-bcce-b302099a8057";

pub(crate) fn random(bytes: &mut [u8]) {
    getrandom::fill(bytes).expect("random");
}

pub(crate) struct Group {
    pub(crate) id: String,
    pub(crate) keys: Keys,
}

pub(crate) struct Server {
    pub(crate) identity: Identity,
    pub(crate) keys: Keys,
    pub(crate) trust: Trust,
    pub(crate) page: GroupPage,
    pub(crate) calls: AtomicUsize,
    pub(crate) fail: AtomicBool,
    pub(crate) pull: Mutex<Value>,
    pub(crate) first: Mutex<Option<GroupPage>>,
    ring: KeyRing,
}

impl Server {
    pub(crate) fn new(keys: Keys) -> Self {
        Self {
            identity: Identity::generate(&mut random, ACCOUNT).expect("identity"),
            page: GroupPage {
                history: new_id(&mut random),
                kid: keys.kid().to_string(),
                position: 0,
                revision: 1,
                more: false,
                after_group: None,
                groups: vec![],
                gone: vec![],
            },
            keys,
            trust: Trust::new(),
            ring: KeyRing::new(),
            calls: AtomicUsize::new(0),
            fail: AtomicBool::new(false),
            pull: Mutex::new(Value::Null),
            first: Mutex::new(None),
        }
    }

    pub(crate) fn create(&mut self, shared: bool) -> Group {
        let group = new_id(&mut random);
        let mut operations = vec![Operation::Create {
            group: group.clone(),
            parent: None,
        }];
        if shared {
            operations.push(Operation::Share {
                group,
                people: vec![],
                inside: vec![],
            });
        }
        self.plan(&operations)
    }

    pub(crate) fn plan(&mut self, operations: &[Operation]) -> Group {
        let caller = Caller {
            identity: &self.identity,
            keys: &self.keys,
            access: Access::EndToEnd,
        };
        self.ring.begin(caller.access, &self.trust);
        let planned = self
            .ring
            .plan(
                &mut random,
                caller,
                (&self.trust, self.page.revision),
                operations,
                &People::new(),
            )
            .expect("plan");
        let Planned::Ready(plan) = planned else {
            panic!("no edit")
        };
        let edit = &plan.request().groups[0];
        let id = edit.id.clone();
        let keys = plan.group(&id).expect("group").keys().clone();
        let previous = self
            .page
            .groups
            .iter()
            .position(|g| g.id == id)
            .map(|i| self.page.groups.remove(i));
        self.page
            .groups
            .push(state(edit, &keys, &self.identity, previous));
        self.page.position += 1;
        self.page.revision += 1;
        self.ring.done(
            &mut self.trust,
            *plan,
            &Changed {
                history: self.page.history.clone(),
                position: self.page.position,
                revision: Some(self.page.revision),
            },
        );
        Group { id, keys }
    }

    pub(crate) fn read(&self, cache: &mut Cache) -> BridgeResult<()> {
        cache
            .read_keys(self, "token")
            .now_or_never()
            .expect("ready")
    }
}

fn state(
    edit: &GroupEdit,
    keys: &Keys,
    identity: &Identity,
    previous: Option<GroupState>,
) -> GroupState {
    let (mut headers, mut past) = previous
        .map(|state| (state.headers, state.past))
        .unwrap_or_default();
    headers.extend_from_slice(&edit.headers);
    if let Some(old) = &edit.past {
        past.push(PastKey {
            kid: old.kid.clone(),
            next_kid: keys.kid().to_string(),
            wrap: old.wrap.clone(),
        });
    }
    let members = if headers.is_empty() {
        vec![]
    } else {
        vec![Person {
            account: ACCOUNT.into(),
            accepted: true,
            open: false,
            signing: identity.public().signing,
            vouch: None,
        }]
    };
    GroupState {
        id: edit.id.clone(),
        own: edit.own.clone(),
        headers,
        grant: edit.grants.first().map(|g| g.sealed.clone()),
        slot: edit.slot.clone(),
        past,
        accepted: true,
        members,
    }
}

impl Api for Server {
    async fn send_as(
        &self,
        _: Method,
        path: &str,
        _: Option<&str>,
        _: Option<&Value>,
        _: &str,
    ) -> BridgeResult<Answer> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        if self.fail.swap(false, Ordering::Relaxed) {
            return Err(BridgeError::Network("offline".into()));
        }
        let body = match path {
            "api/auth/me" => json!({"data":{"id":ACCOUNT}}),
            "api/auth/sharing" => {
                let revision = self.page.revision;
                let saved = self
                    .identity
                    .save(&mut random, &self.keys, &self.trust, revision - 1)
                    .expect("sharing");
                let mut data = json!(saved);
                data["revision"] = json!(revision);
                json!({"data":data})
            }
            "api/auth/vault/retired" => json!({"items":[]}),
            "api/v1/sync" => self.pull.lock().expect("pull").take(),
            path if path.starts_with("api/auth/sharing/groups?since=") => {
                let mut page = self
                    .first
                    .lock()
                    .expect("page")
                    .take()
                    .unwrap_or_else(|| self.page.clone());
                if path.split('&').next()
                    == Some(format!("api/auth/sharing/groups?since={}", page.position).as_str())
                {
                    page.groups.clear();
                }
                json!({"data":page})
            }
            path if path.starts_with("api/auth/sharing/groups/") => {
                let id = path
                    .split('?')
                    .next()
                    .expect("path")
                    .rsplit('/')
                    .next()
                    .expect("id");
                let Some(state) = self.page.groups.iter().find(|state| state.id == id) else {
                    return Ok(Answer {
                        status: 404,
                        body: Value::Null,
                    });
                };
                json!({"data":state})
            }
            _ => panic!("unexpected request {path}"),
        };
        Ok(Answer { status: 200, body })
    }

    fn agent(&self) -> &str {
        "test"
    }
    fn origin(&self) -> &str {
        "https://tasks.example.com"
    }
    fn now(&self) -> i64 {
        0
    }
    fn fill(&self, bytes: &mut [u8]) {
        random(bytes);
    }
}
