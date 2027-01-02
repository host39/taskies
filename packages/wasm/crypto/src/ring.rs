mod evidence;

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

use rsauth::vault::{
    Access, Caller, Changed, Current, Familiarity, GroupHeader, GroupPage, GroupState, Header,
    Identity, KeyRing, Keys, Operation, People, Plan, Planned, PublicKey, RetiredKey, Rotation,
    Round, Sharing, State, Trust, VaultError,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

use crate::vault::{cached, epoch, keys, replacement};
use crate::{error_name, invalid, read, system, thrown, write};

#[wasm_bindgen(js_name = combineGroupPages)]
pub fn combine_group_pages(pages: JsValue) -> Result<JsValue, JsValue> {
    let pages: Vec<GroupState> = read(pages)?;
    let mut pages = pages.into_iter();
    let mut group = pages.next().ok_or_else(|| invalid("Missing group page."))?;
    for next in pages {
        group.extend(next);
    }
    write(&group)
}

struct Owner {
    keys: Keys,
    identity: Identity,
    access: Access,
}

impl Owner {
    fn caller(&self) -> Caller<'_> {
        Caller {
            identity: &self.identity,
            keys: &self.keys,
            access: self.access,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Found {
    account: String,
    public_key: PublicKey,
}

#[derive(Serialize)]
struct Request<'a> {
    request: &'a rsauth::vault::SharingChanges,
}

#[derive(Serialize)]
struct Rotated {
    rotation: Rotation,
    header: Header,
    #[serde(skip_serializing_if = "Option::is_none")]
    ring: Option<String>,
}

#[wasm_bindgen]
pub struct ListKeys {
    owner: Owner,
    trust: Trust,
    saved_trust: Trust,
    revision: i64,
    ring: KeyRing,
    people: People,
    round: Option<Round>,
    plan: Option<Box<Plan>>,
    before: BTreeMap<String, String>,
    sealed: Option<String>,
    position: Option<i64>,
    next: Option<i64>,
    recorded: BTreeMap<String, String>,
}

impl std::fmt::Debug for ListKeys {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("ListKeys").finish_non_exhaustive()
    }
}

fn reopen(
    keys: &Keys,
    account: &str,
    stored: Option<String>,
    retired: Option<JsValue>,
) -> Result<(KeyRing, Option<String>), JsValue> {
    let Some(text) = stored else {
        return Ok((KeyRing::new(), None));
    };
    if let Ok(ring) = KeyRing::unseal(keys, account, &text) {
        return Ok((ring, Some(text)));
    }
    if let Some(retired) = retired {
        let retired: Vec<RetiredKey> = read(retired)?;
        for old in taskies_crypto::older(keys, &retired) {
            if let Ok(ring) = KeyRing::unseal(&old, account, &text) {
                return Ok((ring, None));
            }
        }
    }
    Err(thrown(VaultError::Damaged))
}

impl ListKeys {
    fn state(&self) -> State<'_> {
        State {
            identity: &self.owner.identity,
            trust: &self.trust,
            revision: self.revision,
        }
    }

    fn current<'a>(
        &'a self,
        header: &'a Header,
        seen: Option<f64>,
    ) -> Result<Current<'a>, JsValue> {
        Ok(Current {
            keys: &self.owner.keys,
            header,
            seen: epoch(seen)?,
        })
    }

    // A first invitation must save the new contact only if the list change commits.
    fn planned_trust(&self, operations: &[Operation]) -> Result<Cow<'_, Trust>, VaultError> {
        let mut trust = Cow::Borrowed(&self.trust);
        for operation in operations {
            if let Operation::Share { people, .. } | Operation::Add { people, .. } = operation {
                for account in people {
                    if let Some(Some(key)) = self.people.get(account)
                        && trust.familiarity(account, key)? == Familiarity::New
                    {
                        trust.to_mut().accept(account, key, false)?;
                    }
                }
            }
        }
        Ok(trust)
    }

    fn remember(&mut self, revision: i64) {
        self.revision = revision;
        self.saved_trust.clone_from(&self.trust);
    }
}

#[wasm_bindgen]
impl ListKeys {
    pub fn open(
        held: JsValue,
        account: &str,
        access: JsValue,
        sharing: JsValue,
        seen: f64,
        stored: Option<String>,
        retired: Option<JsValue>,
    ) -> Result<Self, JsValue> {
        let keys = keys(held)?;
        let access = read(access)?;
        let sharing: Sharing = read(sharing)?;
        let seen = epoch(Some(seen))?.unwrap_or_default();
        let (identity, trust) = sharing.open(&keys, account, seen, access).map_err(thrown)?;
        let (ring, sealed) = reopen(&keys, account, stored, retired)?;
        Ok(Self {
            owner: Owner {
                keys,
                identity,
                access,
            },
            saved_trust: trust.clone(),
            trust,
            revision: sharing.revision,
            ring,
            people: People::new(),
            round: None,
            plan: None,
            before: BTreeMap::new(),
            sealed,
            position: None,
            next: None,
            recorded: BTreeMap::new(),
        })
    }

    pub fn begin(&mut self) -> String {
        self.plan = None;
        self.next = None;
        let round = self.ring.begin(self.owner.access, &self.trust);
        let query = round.query();
        self.round = Some(round);
        query
    }

    pub fn add(&mut self, page: JsValue) -> Result<Option<String>, JsValue> {
        let round = self
            .round
            .as_mut()
            .ok_or_else(|| invalid("missing sharing round"))?;
        let page: GroupPage = read(page)?;
        let position = page.position;
        let changed = !page.groups.is_empty() || !page.gone.is_empty();
        let more = round.add(&self.owner.keys, page).map_err(thrown)?;
        if changed {
            self.position = None;
        }
        self.next = Some(position);
        Ok(more.then(|| round.query()))
    }

    pub fn behind(&self) -> bool {
        self.round
            .as_ref()
            .is_some_and(|round| round.revision() != self.revision)
    }

    pub fn load(&mut self, sharing: JsValue) -> Result<(), JsValue> {
        let sharing: Sharing = read(sharing)?;
        let (identity, trust) = sharing
            .open(
                &self.owner.keys,
                self.owner.identity.account(),
                self.revision,
                self.owner.access,
            )
            .map_err(thrown)?;
        self.owner.identity = identity;
        self.trust = trust;
        self.remember(sharing.revision);
        Ok(())
    }

    pub fn apply(&mut self) -> Result<JsValue, JsValue> {
        let round = self
            .round
            .take()
            .ok_or_else(|| invalid("missing sharing round"))?;
        let waiting = self
            .ring
            .apply(self.owner.caller(), &mut self.trust, round)
            .map_err(thrown)?;
        if self.position != self.next {
            self.position = self.next;
            self.sealed = None;
        }
        let requests: Vec<_> = waiting
            .into_iter()
            .map(|(id, from)| json!({ "id": id, "from": from }))
            .collect();
        write(&requests)
    }

    pub fn retry(&mut self, answers: JsValue) -> Result<JsValue, JsValue> {
        let answers = read::<Vec<_>>(answers)?;
        if !answers.is_empty() {
            self.sealed = None;
        }
        let errors = self
            .ring
            .retry(self.owner.caller(), &mut self.trust, answers)
            .map_err(thrown)?;
        let problems: Vec<_> = errors
            .into_iter()
            .map(|(group, error)| {
                let name = error_name(&error);
                match error {
                    VaultError::KeyChanged(account) | VaultError::Untrusted(account) => {
                        json!({ "group": group, "name": name, "account": account })
                    }
                    _ => json!({ "group": group, "name": name }),
                }
            })
            .collect();
        write(&problems)
    }

    pub fn revision(&self) -> f64 {
        self.revision as f64
    }

    pub fn unsaved(&self) -> Result<JsValue, JsValue> {
        if !self.trust.worth_saving(&self.saved_trust) {
            return Ok(JsValue::UNDEFINED);
        }
        let update =
            self.owner
                .identity
                .save(&mut system, &self.owner.keys, &self.trust, self.revision);
        write(&update.map_err(thrown)?)
    }

    pub fn saved(&mut self, revision: f64) -> Result<(), JsValue> {
        self.remember(epoch(Some(revision))?.unwrap_or_default());
        Ok(())
    }

    #[wasm_bindgen(js_name = acceptRestore)]
    pub fn accept_restore(&mut self) {
        self.trust.accept_restore();
    }

    pub fn plan(&mut self, operations: JsValue) -> Result<JsValue, JsValue> {
        self.plan = None;
        let operations: Vec<Operation> = read(operations)?;
        let trust = self.planned_trust(&operations).map_err(thrown)?;
        let result = self.ring.plan(
            &mut system,
            self.owner.caller(),
            (&trust, self.revision),
            &operations,
            &self.people,
        );
        match result.map_err(thrown)? {
            Planned::Nothing => Ok(JsValue::UNDEFINED),
            Planned::People(people) => write(&json!({ "people": people })),
            Planned::Ready(plan) => {
                let body = write(&Request {
                    request: plan.request(),
                })?;
                self.plan = Some(plan);
                Ok(body)
            }
            _ => Err(invalid("unknown sharing plan")),
        }
    }

    pub fn know(&mut self, asked: Vec<String>, found: JsValue) -> Result<(), JsValue> {
        let found: Vec<Found> = read(found)?;
        let mut keys: BTreeMap<_, _> = found
            .into_iter()
            .map(|person| (person.account, person.public_key))
            .collect();
        for account in asked {
            let key = keys.remove(&account);
            self.people.entry(account).or_insert(key);
        }
        Ok(())
    }

    #[wasm_bindgen(js_name = forgetPeople)]
    pub fn forget_people(&mut self) {
        self.people.clear();
    }

    #[wasm_bindgen(js_name = leaveOut)]
    pub fn leave_out(&mut self, account: String) {
        self.people.insert(account, None);
    }

    pub fn done(&mut self, answer: JsValue) -> Result<(), JsValue> {
        let answer: Changed = read(answer)?;
        let plan = self
            .plan
            .take()
            .ok_or_else(|| invalid("missing sharing plan"))?;
        self.ring.done(&mut self.trust, *plan, &answer);
        if let Some(revision) = answer.revision {
            self.remember(revision);
        }
        self.sealed = None;
        Ok(())
    }

    pub fn chores(&self) -> Result<JsValue, JsValue> {
        write(
            &self
                .ring
                .chores(self.owner.caller(), &self.trust)
                .map_err(thrown)?,
        )
    }

    pub fn group(&self, id: &str) -> Result<JsValue, JsValue> {
        let Some(group) = self.ring.group(id) else {
            return Ok(JsValue::UNDEFINED);
        };
        let managers: BTreeSet<_> = group
            .header()
            .into_iter()
            .flat_map(GroupHeader::managers)
            .map(|member| member.account.as_str())
            .collect();
        let people: Vec<_> = group
            .members()
            .iter()
            .map(|person| {
                json!({
                    "account": person.account,
                    "manager": managers.contains(person.account.as_str()),
                    "accepted": person.accepted
                })
            })
            .collect();
        write(&json!({
            "id": id,
            "private": group.header().is_none(),
            "accepted": group.accepted(),
            "manages": self.ring.manages(self.owner.identity.account(), id),
            "people": people
        }))
    }

    pub fn writing(&self, id: &str) -> Result<JsValue, JsValue> {
        let Some(keys) = self.ring.writing(&self.owner.keys, &self.trust, id) else {
            return Ok(JsValue::UNDEFINED);
        };
        write(&cached(keys)?)
    }

    pub fn key(&self, id: &str, kid: &str) -> Result<JsValue, JsValue> {
        let group = self
            .ring
            .group(id)
            .ok_or_else(|| thrown(VaultError::OtherKey))?;
        write(&cached(&group.key(kid).map_err(thrown)?)?)
    }

    pub fn admit(&self, id: &str, kid: &str) -> Result<JsValue, JsValue> {
        write(&cached(&self.ring.admit(id, kid).map_err(thrown)?)?)
    }

    #[wasm_bindgen(js_name = beforeRecords)]
    pub fn before_records(&mut self) {
        self.before = self.ring.before_records();
    }

    #[wasm_bindgen(js_name = afterRecords)]
    pub fn after_records(&mut self, completed: Vec<String>) {
        let mut before = std::mem::take(&mut self.before);
        self.ring.after_records(&before, &completed);
        let completed: BTreeSet<_> = completed.into_iter().collect();
        before.retain(|id, _| completed.contains(id));
        if before != self.recorded {
            self.recorded = before;
            self.sealed = None;
        }
    }

    pub fn code(&self) -> Result<String, JsValue> {
        self.owner
            .identity
            .public()
            .code(self.owner.identity.account())
            .map_err(thrown)
    }

    #[wasm_bindgen(js_name = codeOf)]
    pub fn code_of(&self, account: &str, key: JsValue) -> Result<String, JsValue> {
        read::<PublicKey>(key)?.code(account).map_err(thrown)
    }

    pub fn familiarity(&self, account: &str, key: JsValue) -> Result<JsValue, JsValue> {
        let known = self
            .trust
            .familiarity(account, &read(key)?)
            .map_err(thrown)?;
        Ok(JsValue::from_str(match known {
            Familiarity::New => "new",
            Familiarity::Accepted => "accepted",
            Familiarity::Verified => "verified",
            Familiarity::Changed => "changed",
        }))
    }

    pub fn accept(&mut self, account: &str, key: JsValue, verified: bool) -> Result<(), JsValue> {
        self.trust
            .accept(account, &read(key)?, verified)
            .map_err(thrown)
    }

    pub fn take(&mut self, account: &str, key: JsValue) -> Result<bool, JsValue> {
        self.trust.take(account, &read(key)?).map_err(thrown)
    }

    #[wasm_bindgen(js_name = keyNotices)]
    pub fn key_notices(&self) -> Result<JsValue, JsValue> {
        let notices = self
            .trust
            .notices()
            .map(|(account, notice)| {
                let code = notice.code().map_err(thrown)?;
                Ok(json!({
                    "account": account,
                    "code": code,
                    "change": notice.change,
                    "held": self.trust.held(account)
                }))
            })
            .collect::<Result<Vec<_>, JsValue>>()?;
        write(&notices)
    }

    #[wasm_bindgen(js_name = dismissNotice)]
    pub fn dismiss_notice(&mut self, account: &str) {
        self.trust.dismiss(account);
    }

    #[wasm_bindgen(js_name = stopsOnChange)]
    pub fn stops_on_change(&self) -> bool {
        self.trust.stops_on_change()
    }

    #[wasm_bindgen(js_name = stopOnChange)]
    pub fn stop_on_change(&mut self, on: bool) {
        self.trust.stop_on_change(on);
    }

    pub fn changed(&self) -> Vec<String> {
        self.ring.changed(self.owner.caller(), &self.trust)
    }

    pub fn rotate(
        &self,
        header: JsValue,
        new: JsValue,
        seen: Option<f64>,
        server: Option<String>,
    ) -> Result<JsValue, JsValue> {
        let (keys, slots) = replacement(new)?;
        let header = read(header)?;
        let mut trust = self.trust.clone();
        let identity = trust
            .replace(&mut system, &self.owner.identity)
            .map_err(thrown)?;
        let state = State {
            identity: &identity,
            trust: &trust,
            revision: self.revision,
        };
        let (rotation, header) = keys
            .rotate(
                &mut system,
                self.current(&header, seen)?,
                slots,
                state,
                &self.ring,
                server.as_deref(),
            )
            .map_err(thrown)?;
        write(&Rotated {
            rotation,
            header,
            ring: None,
        })
    }

    #[wasm_bindgen(js_name = enableEndToEnd)]
    pub fn enable_end_to_end(
        &self,
        header: JsValue,
        new: JsValue,
        seen: Option<f64>,
    ) -> Result<JsValue, JsValue> {
        let (keys, slots) = replacement(new)?;
        let header = read(header)?;
        let closing = keys
            .enable_end_to_end(
                &mut system,
                self.current(&header, seen)?,
                slots,
                self.state(),
                &self.ring,
            )
            .map_err(thrown)?;
        let ring = closing
            .ring
            .seal(&mut system, &keys, closing.identity.account())
            .map_err(thrown)?;
        write(&Rotated {
            rotation: closing.rotation,
            header: closing.header,
            ring: Some(ring),
        })
    }

    pub fn seal(&mut self) -> Result<String, JsValue> {
        if let Some(sealed) = &self.sealed {
            return Ok(sealed.clone());
        }
        let text = self
            .ring
            .seal(&mut system, &self.owner.keys, self.owner.identity.account())
            .map_err(thrown)?;
        self.sealed = Some(text.clone());
        Ok(text)
    }
}
