//! What sharing a list promises (`docs/sync.md`, "Shared Lists"), checked against any storage:
//! the in-memory fakes here and `PostgreSQL` in `taskies-database`.

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{Value, json};
use taskies_crypto::VaultStatus;
use taskies_domain::model::Task;
use uuid::Uuid;

use crate::domains::sharing::{Member, NewMember, Role, ShareRepository, SharingService};
use crate::domains::sync::{
    Change, Kind, Reason, RecordRepository, SyncService, Synced, Vaults, Write,
};
use crate::shared::errors::{DomainError, DomainResult};
use crate::testing::e2ee;

#[path = "../../tests/support/shared_origins.rs"]
mod shared_origins;

/// Accounts with encryption on, and the groups they are in.
#[derive(Default)]
struct SomeVaults(Mutex<HashSet<Uuid>>, Mutex<HashSet<(Uuid, String)>>);

#[async_trait]
impl Vaults for SomeVaults {
    async fn status(&self, user: Uuid) -> DomainResult<Option<VaultStatus>> {
        let encrypted = self.0.lock().expect("vault lock").contains(&user);
        Ok(encrypted.then(|| e2ee::status(&e2ee::kid())))
    }

    async fn group(&self, user: Uuid, group: &str) -> DomainResult<Option<VaultStatus>> {
        let groups = self.1.lock().expect("group lock");
        let inside = groups.contains(&(user, group.to_owned()));
        Ok(inside.then(|| e2ee::status(&e2ee::group_kid())))
    }
}

/// Four accounts of one server. The owner has two lists, `home` (with a section, a task and its
/// subtask) and `secret` (with a task), an Inbox and a label.
pub struct World {
    records: Arc<dyn RecordRepository>,
    sync: SyncService,
    sharing: SharingService,
    vaults: Arc<SomeVaults>,
    pub owner: Uuid,
    pub editor: Uuid,
    pub viewer: Uuid,
    pub stranger: Uuid,
}

/// A device that keeps what the server tells it, as the apps do.
struct Device {
    user: Uuid,
    cursor: i64,
    records: BTreeMap<(Kind, String), (Value, i64)>,
    joined: HashSet<String>,
}

impl Device {
    fn new(user: Uuid) -> Self {
        Self {
            user,
            cursor: 0,
            records: BTreeMap::new(),
            joined: HashSet::new(),
        }
    }

    fn get(&self, kind: Kind, id: &str) -> Option<&Value> {
        self.records
            .get(&(kind, id.to_owned()))
            .map(|(data, _)| data)
    }

    fn has(&self, id: &str) -> bool {
        self.records.keys().any(|(_, key)| key == id)
    }

    fn store(&mut self, kind: Kind, id: &str, data: Option<Value>, seq: i64) {
        let key = (kind, id.to_owned());
        match data {
            Some(data) => self.records.insert(key, (data, seq)),
            None => self.records.remove(&key),
        };
    }

    /// Pushes and pulls until nothing is left, then checks that a new device would hold the same.
    async fn sync(&mut self, world: &World, push: Vec<Change>) -> Synced {
        let first = self.exchange(world, push).await;
        let mut more = first.more;
        while more {
            more = self.exchange(world, Vec::new()).await.more;
        }
        let mut fresh = Self::new(self.user);
        while fresh.exchange(world, Vec::new()).await.more {}
        assert_eq!(self.records, fresh.records, "a new device holds the same");
        first
    }

    async fn exchange(&mut self, world: &World, push: Vec<Change>) -> Synced {
        let synced = world
            .sync
            .sync(self.user, self.cursor, push.clone())
            .await
            .expect("synced");
        if let Some(shares) = &synced.shares {
            self.joined = shares
                .iter()
                .filter(|share| share.role != Role::Owner)
                .map(|share| share.list.clone())
                .collect();
        }
        for accepted in &synced.accepted {
            let change = push
                .iter()
                .find(|change| change.id == accepted.id && change.kind == accepted.kind.as_str())
                .expect("pushed");
            self.store(
                accepted.kind,
                &accepted.id,
                change.data.clone(),
                accepted.seq,
            );
        }
        for record in synced
            .rejected
            .iter()
            .filter_map(|rejected| rejected.current.as_ref())
            .chain(&synced.pull)
        {
            self.store(record.kind, &record.id, record.data.clone(), record.seq);
        }
        self.cursor = synced.cursor;
        synced
    }

    /// An edit of a record the device holds.
    fn edit(&self, kind: Kind, id: &str, fields: &Value, at: i64) -> Change {
        let (data, seq) = self
            .records
            .get(&(kind, id.to_owned()))
            .expect("the device holds it");
        let source_list = crate::domains::sharing::list_of(kind, data)
            .filter(|list| self.joined.contains(*list))
            .map(str::to_owned);
        let mut data = data.clone();
        for (field, value) in fields.as_object().expect("fields") {
            data[field] = value.clone();
        }
        data["updatedAt"] = json!(at);
        Change {
            source_list,
            kind: kind.as_str().to_owned(),
            id: id.to_owned(),
            data: Some(data),
            updated_at: at,
            base: Some(*seq),
        }
    }

    fn delete(&self, kind: Kind, id: &str, at: i64) -> Change {
        let mut change = self.edit(kind, id, &json!({}), at);
        change.data = None;
        change
    }
}

fn change(kind: Kind, data: Value) -> Change {
    Change {
        source_list: None,
        kind: kind.as_str().to_owned(),
        id: data["id"].as_str().expect("id").to_owned(),
        updated_at: data["updatedAt"].as_i64().unwrap_or_default(),
        data: Some(data),
        base: None,
    }
}

fn list(id: &str, name: &str) -> Change {
    change(
        Kind::Projects,
        json!({ "id": id, "name": name, "createdAt": 1, "updatedAt": 1 }),
    )
}

fn task(id: &str, list: &str, fields: &Value, at: i64) -> Change {
    let mut data = json!({
        "id": id, "projectId": list, "title": id, "labels": [], "createdAt": 1, "updatedAt": at,
    });
    for (field, value) in fields.as_object().expect("fields") {
        data[field] = value.clone();
    }
    let task: Task = serde_json::from_value(data).expect("task");
    change(Kind::Tasks, serde_json::to_value(task).expect("json"))
}

fn code(result: DomainResult<()>) -> String {
    match result.expect_err("refused") {
        DomainError::EntityNotFound { .. } => "NOT_FOUND".to_owned(),
        DomainError::Forbidden { .. } => "FORBIDDEN".to_owned(),
        DomainError::Validation { .. } => "VALIDATION".to_owned(),
        DomainError::BusinessRule { rule_code, .. } => rule_code,
        other => panic!("unexpected {other:?}"),
    }
}

fn seen(members: Vec<Member>) -> Vec<(Uuid, Role)> {
    let role = |member: Member| (member.user, member.role);
    members.into_iter().map(role).collect()
}

/// The message of the only refused change.
fn refusal(synced: &Synced) -> &str {
    assert!(synced.accepted.is_empty(), "nothing is accepted");
    assert_eq!(synced.rejected.len(), 1);
    assert_eq!(synced.rejected[0].reason, Reason::Conflict);
    synced.rejected[0].message.as_deref().unwrap_or_default()
}

impl World {
    /// Four accounts without records.
    pub async fn new(
        records: Arc<dyn RecordRepository>,
        shares: Arc<dyn ShareRepository>,
        [owner, editor, viewer, stranger]: [Uuid; 4],
    ) -> Self {
        let vaults = Arc::new(SomeVaults::default());
        let world = Self {
            records: Arc::clone(&records),
            sync: SyncService::new(records).vaults(Arc::clone(&vaults) as Arc<dyn Vaults>),
            sharing: SharingService::new(shares, Arc::clone(&vaults) as Arc<dyn Vaults>),
            vaults,
            owner,
            editor,
            viewer,
            stranger,
        };
        // The reserved id is protected even without an Inbox flag.
        let inbox = list("inbox", "Inbox");
        let private = json!({
            "sectionId": "shelf", "labels": ["private"], "dueDate": "2026-12-24",
            "links": [{ "app": "habits", "server": "https://habits.example.com", "id": "h1" }],
        });
        let push = vec![
            inbox,
            list("home", "Home"),
            list("secret", "Secret"),
            change(
                Kind::Labels,
                json!({ "id": "private", "name": "private", "createdAt": 1, "updatedAt": 1 }),
            ),
            change(
                Kind::Sections,
                json!({ "id": "shelf", "projectId": "home", "name": "Shelf", "createdAt": 1, "updatedAt": 1 }),
            ),
            task("milk", "home", &private, 1),
            task("oat", "home", &json!({ "parentId": "milk" }), 1),
            task("gift", "secret", &json!({}), 1),
        ];
        let count = push.len();
        let synced = world.sync.sync(owner, 0, push).await.expect("synced");
        assert_eq!(synced.accepted.len(), count, "{:?}", synced.rejected);
        world
    }

    async fn invite(&self, user: Uuid, role: Role) -> DomainResult<()> {
        let member = NewMember {
            user,
            role,
            invited_as: "someone".to_owned(),
        };
        self.sharing.invite(self.owner, "home", member).await
    }

    /// The stranger shares the list `club`, with a task named like the owner's `milk`.
    async fn join_club(&self, user: Uuid) {
        let push = vec![
            list("club", "Club"),
            task("milk", "club", &json!({ "title": "Twin" }), 1),
        ];
        let synced = self.sync.sync(self.stranger, 0, push).await;
        assert_eq!(synced.expect("synced").accepted.len(), 2);
        let member = NewMember {
            user,
            role: Role::Editor,
            invited_as: "someone".to_owned(),
        };
        let invited = self.sharing.invite(self.stranger, "club", member).await;
        invited.expect("invited");
        let open = self.sharing.invitations(user).await.expect("invitations");
        self.sharing.accept(user, open[0].id).await.expect("joined");
    }

    async fn join(&self, user: Uuid, role: Role) {
        self.invite(user, role).await.expect("invited");
        let open = self.sharing.invitations(user).await.expect("invitations");
        self.sharing.accept(user, open[0].id).await.expect("joined");
    }

    /// The owner, an editor and a viewer of `home`, each with a synced device.
    async fn shared(&self) -> [Device; 3] {
        self.join(self.editor, Role::Editor).await;
        self.join(self.viewer, Role::Viewer).await;
        let mut devices = [self.owner, self.editor, self.viewer].map(Device::new);
        for device in &mut devices {
            device.sync(self, Vec::new()).await;
        }
        devices
    }

    /// Who may see and change the people in a list.
    pub async fn checks_membership(&self) {
        self.invitation_gives_no_access().await;
        self.join(self.viewer, Role::Viewer).await;
        let invited = self.invite(self.stranger, Role::Editor).await;
        invited.expect("invited");
        self.members_see_who_joined().await;
        self.members_manage_only_themselves().await;
        self.strangers_find_no_list().await;
        self.owner_limits().await;
        self.ways_out().await;
    }

    async fn invitation_gives_no_access(&self) {
        let sharing = &self.sharing;
        let Self {
            owner,
            editor,
            stranger,
            ..
        } = *self;
        self.invite(editor, Role::Editor).await.expect("invited");
        let open = sharing.invitations(editor).await.expect("invitations");
        assert_eq!(
            (open.len(), &open[0].project["name"], open[0].owner),
            (1, &json!("Home"), owner)
        );
        assert_eq!(
            code(sharing.members(editor, "home").await.map(drop)),
            "NOT_FOUND"
        );
        let mut device = Device::new(editor);
        device.sync(self, Vec::new()).await;
        assert!(device.records.is_empty(), "nothing before accepting");
        assert_eq!(
            code(self.invite(editor, Role::Viewer).await),
            "ALREADY_MEMBER"
        );

        // Nobody else can use or see it.
        assert!(
            sharing
                .invitations(stranger)
                .await
                .expect("none")
                .is_empty()
        );
        assert_eq!(
            code(sharing.accept(stranger, open[0].id).await),
            "NOT_FOUND"
        );
        assert_eq!(
            code(sharing.decline(stranger, open[0].id).await),
            "NOT_FOUND"
        );
        sharing.accept(editor, open[0].id).await.expect("accepted");
        assert_eq!(code(sharing.accept(editor, open[0].id).await), "NOT_FOUND");
        assert_eq!(code(sharing.decline(editor, open[0].id).await), "NOT_FOUND");
    }

    /// Members see everyone who joined; the owner also sees the open invitation.
    async fn members_see_who_joined(&self) {
        let sharing = &self.sharing;
        let Self {
            owner,
            editor,
            viewer,
            stranger,
            ..
        } = *self;
        let joined = vec![
            (owner, Role::Owner),
            (editor, Role::Editor),
            (viewer, Role::Viewer),
        ];
        for member in [editor, viewer] {
            let members = sharing.members(member, "home").await.expect("members");
            assert_eq!(seen(members), joined);
        }
        let members = sharing.members(owner, "home").await.expect("members");
        assert_eq!(members[3].invited_as.as_deref(), Some("someone"));
        assert_eq!(members.len(), 4);
        assert_eq!(
            code(sharing.members(stranger, "home").await.map(drop)),
            "NOT_FOUND"
        );
    }

    /// Members manage nobody but themselves, and nobody removes the owner.
    async fn members_manage_only_themselves(&self) {
        let sharing = &self.sharing;
        let Self {
            owner,
            editor,
            viewer,
            stranger,
            ..
        } = *self;
        for member in [editor, viewer] {
            let new = NewMember {
                user: Uuid::new_v4(),
                role: Role::Viewer,
                invited_as: "x".to_owned(),
            };
            assert_eq!(
                code(sharing.check_invite(member, "home").await),
                "FORBIDDEN"
            );
            assert_eq!(code(sharing.invite(member, "home", new).await), "FORBIDDEN");
            for user in [owner, editor, viewer, stranger] {
                let change = sharing.set_role(member, "home", user, Role::Editor).await;
                assert_eq!(code(change), "FORBIDDEN");
            }
            assert_eq!(
                code(sharing.remove(member, "home", owner).await),
                "OWNER_STAYS"
            );
            let other = if member == editor { viewer } else { editor };
            for user in [other, stranger] {
                assert_eq!(
                    code(sharing.remove(member, "home", user).await),
                    "FORBIDDEN"
                );
            }
        }
    }

    async fn strangers_find_no_list(&self) {
        let sharing = &self.sharing;
        let Self {
            owner,
            editor,
            stranger,
            ..
        } = *self;
        assert_eq!(
            code(sharing.check_invite(stranger, "home").await),
            "NOT_FOUND"
        );
        for user in [owner, editor, stranger] {
            assert_eq!(
                code(sharing.remove(stranger, "home", user).await),
                "NOT_FOUND"
            );
            let change = sharing.set_role(stranger, "home", user, Role::Viewer).await;
            assert_eq!(code(change), "NOT_FOUND");
        }
    }

    /// What cannot be shared, or granted.
    async fn owner_limits(&self) {
        let sharing = &self.sharing;
        let Self { owner, editor, .. } = *self;
        assert_eq!(
            code(sharing.check_invite(owner, "inbox").await),
            "INBOX_NOT_SHARED"
        );
        assert_eq!(
            code(sharing.check_invite(owner, "missing").await),
            "NOT_FOUND"
        );
        assert_eq!(code(self.invite(owner, Role::Editor).await), "VALIDATION");
        let grant = sharing.set_role(owner, "home", editor, Role::Owner).await;
        assert_eq!(code(grant), "VALIDATION");
        assert_eq!(
            code(sharing.remove(owner, "home", owner).await),
            "OWNER_STAYS"
        );
    }

    /// Everyone leaves in their own way.
    async fn ways_out(&self) {
        let sharing = &self.sharing;
        let Self {
            owner,
            editor,
            viewer,
            stranger,
            ..
        } = *self;
        sharing
            .remove(owner, "home", stranger)
            .await
            .expect("withdrawn");
        assert!(
            sharing
                .invitations(stranger)
                .await
                .expect("none")
                .is_empty()
        );
        sharing
            .remove(owner, "home", editor)
            .await
            .expect("removed");
        sharing.remove(viewer, "home", viewer).await.expect("left");
        assert_eq!(
            code(sharing.members(viewer, "home").await.map(drop)),
            "NOT_FOUND"
        );
        let members = sharing.members(owner, "home").await.expect("members");
        assert_eq!(seen(members), vec![(owner, Role::Owner)]);
        self.invite(stranger, Role::Editor).await.expect("invited");
        let open = sharing.invitations(stranger).await.expect("invitations");
        sharing
            .decline(stranger, open[0].id)
            .await
            .expect("declined");
        assert_eq!(
            code(sharing.accept(stranger, open[0].id).await),
            "NOT_FOUND"
        );
    }

    /// What members get, and what an editor may change.
    pub async fn checks_editing(&self) {
        let mut devices = self.shared().await;
        self.editor_edits(&mut devices).await;
        self.editor_keeps_the_list(&mut devices[1]).await;
        self.tasks_move_in_and_out(&mut devices).await;
    }

    async fn editor_edits(&self, [owner, editor, viewer]: &mut [Device; 3]) {
        for member in [&*editor, &*viewer] {
            let ids: Vec<&str> = member.records.keys().map(|(_, id)| id.as_str()).collect();
            assert_eq!(
                ids,
                ["home", "shelf", "milk", "oat"],
                "the list and no more"
            );
            let milk = member.get(Kind::Tasks, "milk").expect("milk");
            assert_eq!(milk["labels"], json!([]));
            assert!(milk.get("links").is_none());
        }

        // An editor adds and changes tasks, for everyone.
        let mut eggs = task("eggs", "home", &json!({ "labels": ["mine"] }), 5);
        eggs.data.as_mut().expect("data")["unknown"] = json!("x");
        let push = vec![
            eggs,
            editor.edit(
                Kind::Tasks,
                "milk",
                &json!({ "title": "Oat milk", "labels": ["mine"] }),
                5,
            ),
        ];
        assert_eq!(editor.sync(self, push).await.accepted.len(), 2);
        owner.sync(self, Vec::new()).await;
        viewer.sync(self, Vec::new()).await;
        let milk = owner.get(Kind::Tasks, "milk").expect("milk");
        assert_eq!(milk["title"], "Oat milk");
        assert_eq!(
            milk["labels"],
            json!(["private"]),
            "the owner's labels stay"
        );
        assert_eq!(milk["links"][0]["id"], "h1");
        for device in [&*owner, &*editor, &*viewer] {
            let eggs = device.get(Kind::Tasks, "eggs").expect("eggs");
            assert_eq!(eggs["labels"], json!([]), "a member's labels stay out");
            assert!(eggs.get("unknown").is_none(), "only known fields are kept");
        }
    }

    async fn editor_keeps_the_list(&self, editor: &mut Device) {
        for push in [
            editor.edit(Kind::Projects, "home", &json!({ "name": "Mine" }), 9),
            editor.delete(Kind::Projects, "home", 9),
        ] {
            let synced = editor.sync(self, vec![push]).await;
            assert_eq!(refusal(&synced), "Only the owner can change a shared list.");
            assert_eq!(
                editor.get(Kind::Projects, "home").expect("home")["name"],
                "Home"
            );
        }
    }

    async fn tasks_move_in_and_out(&self, [owner, editor, viewer]: &mut [Device; 3]) {
        let push = vec![
            editor.delete(Kind::Tasks, "eggs", 10),
            list("own", "Own"),
            editor.edit(
                Kind::Tasks,
                "oat",
                &json!({ "projectId": "own", "parentId": null }),
                10,
            ),
            task("bread", "own", &json!({}), 10),
        ];
        assert_eq!(editor.sync(self, push).await.accepted.len(), 4);
        for device in [&mut *owner, &mut *viewer] {
            device.sync(self, Vec::new()).await;
            assert!(!device.has("eggs") && !device.has("oat") && !device.has("bread"));
        }
        assert!(editor.has("oat"));
        let push = editor.edit(Kind::Tasks, "bread", &json!({ "projectId": "home" }), 11);
        assert_eq!(editor.sync(self, vec![push]).await.accepted.len(), 1);
        for device in [&mut *owner, &mut *viewer] {
            device.sync(self, Vec::new()).await;
            assert!(device.has("bread"));
        }

        // The owner takes a task out, and members lose it.
        let push = owner.edit(Kind::Tasks, "bread", &json!({ "projectId": "secret" }), 12);
        owner.sync(self, vec![push]).await;
        let stale = editor.edit(Kind::Tasks, "bread", &json!({ "title": "Late" }), 13);
        editor.sync(self, vec![stale]).await;
        owner.sync(self, Vec::new()).await;
        viewer.sync(self, Vec::new()).await;
        assert!(!editor.has("bread") && !viewer.has("bread"));
        assert_eq!(
            owner.get(Kind::Tasks, "bread").expect("bread")["title"],
            "bread"
        );
    }

    /// Every way a viewer could try to change a list.
    pub async fn checks_viewing(&self) {
        let [mut owner, _, mut viewer] = self.shared().await;
        let before = owner.records.clone();
        viewer.sync(self, vec![list("own", "Own")]).await;
        let own = task("mine", "own", &json!({}), 20);
        viewer.sync(self, vec![own]).await;
        let held = viewer.records.clone();
        let moved = json!({ "projectId": "own" });
        for push in [
            viewer.edit(Kind::Tasks, "milk", &json!({ "title": "No" }), 30),
            viewer.edit(Kind::Sections, "shelf", &json!({ "name": "No" }), 30),
            viewer.edit(Kind::Tasks, "milk", &moved, 30),
            viewer.edit(Kind::Tasks, "mine", &json!({ "projectId": "home" }), 30),
            viewer.delete(Kind::Tasks, "milk", 30),
            viewer.delete(Kind::Sections, "shelf", 30),
            task("new", "home", &json!({}), 30),
        ] {
            let synced = viewer.sync(self, vec![push]).await;
            assert_eq!(refusal(&synced), "You can only view this list.");
            assert_eq!(viewer.records, held, "the device goes back");
        }
        owner.sync(self, Vec::new()).await;
        assert_eq!(owner.records, before, "nothing reached the owner");

        // A new role counts from the next sync.
        let promote = self
            .sharing
            .set_role(self.owner, "home", self.viewer, Role::Editor);
        promote.await.expect("changed");
        let push = viewer.edit(Kind::Tasks, "milk", &json!({ "title": "Yes" }), 40);
        assert_eq!(viewer.sync(self, vec![push]).await.accepted.len(), 1);
        let demote = self
            .sharing
            .set_role(self.owner, "home", self.viewer, Role::Viewer);
        demote.await.expect("changed");
        let push = viewer.edit(Kind::Tasks, "milk", &json!({ "title": "No" }), 50);
        let synced = viewer.sync(self, vec![push]).await;
        assert_eq!(refusal(&synced), "You can only view this list.");
    }

    /// Records of the owner outside the list, and of other accounts, cannot be reached by id.
    pub async fn checks_isolation(&self) {
        let [mut owner, mut editor, _] = self.shared().await;
        let before = owner.records.clone();

        // An id the owner uses in another list: the change is refused and tells nothing.
        let synced = editor
            .sync(self, vec![task("gift", "home", &json!({}), 90)])
            .await;
        assert_eq!(refusal(&synced), "");
        assert_eq!(
            synced.rejected[0].current.as_ref().expect("record").data,
            None
        );
        // The same id in the editor's own list is a record of theirs, and so is a list.
        let push = vec![
            list("secret", "Mine"),
            task("gift", "secret", &json!({}), 91),
        ];
        assert_eq!(editor.sync(self, push).await.accepted.len(), 2);
        owner.sync(self, Vec::new()).await;
        assert_eq!(owner.records, before);

        // Someone who is not in the list writes to their own account only.
        let mut stranger = Device::new(self.stranger);
        let push = vec![
            task("milk", "home", &json!({ "title": "Mine" }), 95),
            task("new", "home", &json!({}), 95),
        ];
        stranger.sync(self, push).await;
        owner.sync(self, Vec::new()).await;
        assert_eq!(owner.records, before);
        assert_eq!(stranger.records.len(), 2);

        // Nor can an invitation replace what the account has.
        stranger.sync(self, vec![list("home", "My home")]).await;
        self.invite(self.stranger, Role::Editor)
            .await
            .expect("invited");
        let open = self.sharing.invitations(self.stranger).await.expect("open");
        assert_eq!(
            code(self.sharing.accept(self.stranger, open[0].id).await),
            "LIST_EXISTS"
        );
    }

    /// Two owners have a record with the same id: a member of both lists keeps the one of the list
    /// joined first, and edits that one.
    pub async fn checks_same_ids(&self) {
        let [mut owner, mut editor, _] = self.shared().await;
        self.join_club(self.editor).await;
        editor.sync(self, Vec::new()).await;
        assert!(editor.has("club"));
        let milk = editor.get(Kind::Tasks, "milk").expect("milk");
        assert_eq!(milk["title"], "milk");
        let push = editor.edit(Kind::Tasks, "milk", &json!({ "title": "Mine" }), 20);
        assert_eq!(editor.sync(self, vec![push]).await.accepted.len(), 1);
        owner.sync(self, Vec::new()).await;
        let milk = owner.get(Kind::Tasks, "milk").expect("milk");
        assert_eq!(milk["title"], "Mine");
        let mut stranger = Device::new(self.stranger);
        stranger.sync(self, Vec::new()).await;
        let milk = stranger.get(Kind::Tasks, "milk").expect("milk");
        assert_eq!(milk["title"], "Twin");
    }

    /// A restored backup can bring back a list of the account's own with the id of one it joined:
    /// what the account adds to its list stays its own.
    pub async fn checks_restored_list(&self) {
        let [mut owner, _, _] = self.shared().await;
        let restored = list("home", "My home");
        let mut transaction = self.records.begin(self.editor).await.expect("begun");
        let write = Write {
            kind: Kind::Projects,
            id: restored.id,
            data: restored.data,
            updated_at: 30,
        };
        transaction.write(&[write]).await.expect("written");
        transaction.commit().await.expect("committed");

        let push = vec![task("diary", "home", &json!({}), 31)];
        let synced = self.sync.sync(self.editor, 0, push).await.expect("synced");
        assert_eq!(synced.accepted.len(), 1);
        assert_eq!(synced.shares, Some(Vec::new()));
        owner.sync(self, Vec::new()).await;
        assert!(!owner.has("diary"));
    }

    /// Leaving, being removed, and the end of a list.
    pub async fn checks_leaving(&self) {
        let [mut owner, mut editor, mut viewer] = self.shared().await;
        self.sharing
            .remove(self.owner, "home", self.editor)
            .await
            .expect("removed");
        // Edits made offline before learning about it are refused, new tasks included.
        let push = vec![
            editor.edit(Kind::Tasks, "milk", &json!({ "title": "Late" }), 60),
            task("late", "home", &json!({}), 60),
        ];
        let synced = editor.sync(self, push).await;
        assert!(synced.accepted.is_empty());
        for rejected in &synced.rejected {
            let message = rejected.message.as_deref();
            assert_eq!(message, Some("This list is no longer shared with you."));
        }
        assert!(editor.records.is_empty(), "everything left with them");
        owner.sync(self, Vec::new()).await;
        assert!(!owner.has("late"));
        assert_eq!(
            owner.get(Kind::Tasks, "milk").expect("milk")["title"],
            "milk"
        );

        // Coming back brings everything back.
        self.join(self.editor, Role::Editor).await;
        editor.sync(self, Vec::new()).await;
        assert_eq!(editor.records.len(), 4);

        // Deleting the list ends it for everyone.
        let push = vec![
            owner.delete(Kind::Projects, "home", 70),
            owner.delete(Kind::Sections, "shelf", 70),
            owner.delete(Kind::Tasks, "milk", 70),
            owner.delete(Kind::Tasks, "oat", 70),
        ];
        assert_eq!(owner.sync(self, push).await.accepted.len(), 4);
        for device in [&mut editor, &mut viewer] {
            let synced = device.sync(self, Vec::new()).await;
            assert!(device.records.is_empty());
            assert_eq!(synced.shares, Some(Vec::new()));
        }
    }

    /// Encryption and sharing exclude each other.
    pub async fn checks_encryption(&self) {
        let [_, mut editor, mut viewer] = self.shared().await;
        self.invite(self.stranger, Role::Editor)
            .await
            .expect("invited");
        let encrypt = |user: Uuid| self.vaults.0.lock().expect("vault lock").insert(user);

        // A member who turns it on leaves, and cannot join.
        encrypt(self.editor);
        encrypt(self.stranger);
        assert_eq!(
            code(self.invite(self.editor, Role::Editor).await),
            "MEMBER_ENCRYPTED"
        );
        let synced = editor.sync(self, Vec::new()).await;
        assert_eq!(synced.shares, Some(Vec::new()));
        assert!(editor.records.is_empty());
        let open = self.sharing.invitations(self.stranger).await.expect("open");
        assert_eq!(
            code(self.sharing.accept(self.stranger, open[0].id).await),
            "ENCRYPTION_ON"
        );

        // An owner who turns it on stops sharing with their next sync, before any record is
        // encrypted, so no member adds readable records to the account.
        encrypt(self.owner);
        assert_eq!(
            code(self.sharing.check_invite(self.owner, "home").await),
            "LIST_NOT_ENCRYPTED"
        );
        let mut owner = Device::new(self.owner);
        let synced = owner.sync(self, Vec::new()).await;
        assert_eq!(synced.shares, Some(Vec::new()));
        assert!(owner.has("milk"));
        let late = viewer
            .sync(self, vec![task("late", "home", &json!({}), 80)])
            .await;
        assert_eq!(refusal(&late), "This list is no longer shared with you.");
        assert_eq!(late.shares, Some(Vec::new()));
        assert!(viewer.records.is_empty());
        let open = self.sharing.invitations(self.stranger).await.expect("open");
        assert!(open.is_empty(), "open invitations end too");
    }

    /// Lists between encrypted accounts: the server only reads the list, the group and the key id.
    pub async fn checks_encrypted_lists(&self) {
        for user in [self.owner, self.editor, self.viewer] {
            self.vaults.0.lock().expect("vault lock").insert(user);
        }
        let mut owner = Device::new(self.owner);
        self.list_gets_a_group(&mut owner).await;
        self.group_comes_before_the_list().await;
        let mut editor = Device::new(self.editor);
        editor.sync(self, Vec::new()).await;
        self.members_see_only_their_part(&mut owner, &mut editor)
            .await;
        self.list_keeps_its_group(&mut owner, &mut editor).await;
        self.turning_off_ends_encrypted_lists(&mut owner, &mut editor)
            .await;
    }

    fn enter(&self, user: Uuid, group: &str) {
        let mut groups = self.vaults.1.lock().expect("group lock");
        groups.insert((user, group.to_owned()));
    }

    async fn list_gets_a_group(&self, owner: &mut Device) {
        let project = || {
            vec![
                sealed(Kind::Projects, "home", "home", "Home", Some("private")),
                sealed(Kind::Tasks, "milk", "home", "Milk", Some("private")),
            ]
        };
        owner.sync(self, Vec::new()).await;
        assert_eq!(rule(&owner.sync(self, project()).await), REPLACED);
        self.enter(self.owner, "g");
        let synced = owner.sync(self, project()).await;
        assert_eq!(synced.accepted.len(), 2, "{:?}", synced.rejected);
        let synced = owner.sync(self, Vec::new()).await;
        let shares = synced.shares.expect("shares");
        assert_eq!(shares.len(), 1);
        assert_eq!(shares[0].group.as_deref(), Some("g"));
        assert!(shares[0].people.is_empty());
    }

    async fn group_comes_before_the_list(&self) {
        assert_eq!(
            code(self.invite(self.stranger, Role::Editor).await),
            "MEMBER_NOT_ENCRYPTED"
        );
        self.invite(self.editor, Role::Editor)
            .await
            .expect("invited");
        let sharing = &self.sharing;
        let open = sharing.invitations(self.editor).await.expect("open");
        assert_eq!((open.len(), open[0].list.as_str()), (1, "home"));
        assert!(open[0].project.get("own").is_none());
        let early = sharing.accept(self.editor, open[0].id).await;
        assert_eq!(code(early), "KEY_NOT_ACCEPTED");
        self.enter(self.editor, "g");
        let joined = sharing.accept(self.editor, open[0].id).await;
        joined.expect("joined");
    }

    async fn members_see_only_their_part(&self, owner: &mut Device, editor: &mut Device) {
        assert_eq!(editor.records.len(), 4, "the list, its section and tasks");
        let milk = editor.get(Kind::Tasks, "milk").expect("milk");
        assert!(milk.get("own").is_none());
        assert!(!editor.has("gift"));

        // What a member sends for the owner alone is dropped.
        let mut edit = sealed(Kind::Tasks, "milk", "home", "Oat milk", Some("forged"));
        edit.source_list = Some("home".to_owned());
        let sent = edit.data.clone().expect("data");
        let synced = editor.sync(self, vec![at(edit, 20)]).await;
        assert_eq!(synced.accepted.len(), 1, "{:?}", synced.rejected);
        let before = owner.get(Kind::Tasks, "milk").expect("milk").clone();
        owner.sync(self, Vec::new()).await;
        let after = owner.get(Kind::Tasks, "milk").expect("milk");
        assert_eq!(after["shared"], sent["shared"]);
        assert_eq!(after["own"], before["own"]);
    }

    async fn list_keeps_its_group(&self, owner: &mut Device, editor: &mut Device) {
        // A device that has not seen the group yet cannot end the sharing.
        let mut unaware = sealed(Kind::Projects, "home", "home", "Home", None);
        unaware.data = Some(e2ee::envelope("projects", "home", &json!({ "id": "home" })));
        let synced = owner.sync(self, vec![at(unaware, 30)]).await;
        assert_eq!(rule(&synced), REPLACED);

        self.enter(self.editor, "other");
        for (group, kid) in [("other", None), ("g", Some(e2ee::kid()))] {
            let mut stray = sealed(Kind::Tasks, "new", "home", "New", None);
            let data = stray.data.as_mut().expect("data");
            data["group"] = json!(group);
            if let Some(kid) = kid {
                data["shared"]["kid"] = json!(kid);
            }
            let synced = editor.sync(self, vec![stray]).await;
            assert_eq!(rule(&synced), REPLACED, "{group}");
        }
        let plain = task("new", "home", &json!({}), 30);
        let synced = editor.sync(self, vec![plain]).await;
        assert_eq!(rule(&synced), "ENCRYPTION_REQUIRED");
    }

    async fn turning_off_ends_encrypted_lists(&self, owner: &mut Device, editor: &mut Device) {
        let plain = task("milk", "home", &json!({ "title": "Milk" }), 40);
        let synced = self.sync.sync_plaintext(self.owner, 0, vec![plain]).await;
        let synced = synced.expect("synced");
        assert_eq!(synced.accepted.len(), 1, "{:?}", synced.rejected);
        assert_eq!(synced.shares, Some(Vec::new()));
        let gone = editor.sync(self, Vec::new()).await;
        assert_eq!(gone.shares, Some(Vec::new()));
        assert!(editor.records.is_empty());
        owner.sync(self, Vec::new()).await;
        assert_eq!(
            owner.get(Kind::Tasks, "milk").expect("milk")["title"],
            "Milk"
        );
    }
}

/// The code of a record under a key that is not the current one.
const REPLACED: &str = "ENCRYPTION_KEY_REPLACED";

/// The code all refused changes have.
fn rule(synced: &Synced) -> &'static str {
    assert!(synced.accepted.is_empty(), "nothing is accepted");
    let codes: HashSet<_> = synced.rejected.iter().map(|change| change.code).collect();
    assert_eq!(codes.len(), 1, "{:?}", synced.rejected);
    codes.into_iter().next().flatten().unwrap_or_default()
}

/// A record of `list` under the key of the group `g`, with `own` for the owner alone.
fn sealed(kind: Kind, id: &str, list: &str, text: &str, own: Option<&str>) -> Change {
    let own = own.map(|own| json!({ "own": own }));
    let names = [kind.as_str(), id];
    let data = e2ee::shared(names, [list, "g"], &json!({ "text": text }), own.as_ref());
    Change {
        source_list: None,
        kind: kind.as_str().to_owned(),
        id: id.to_owned(),
        data: Some(data),
        updated_at: 10,
        base: None,
    }
}

fn at(change: Change, updated_at: i64) -> Change {
    Change {
        updated_at,
        ..change
    }
}
