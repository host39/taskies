//! Storage-independent shared-write checks, used by the memory and PostgreSQL suites.

use serde_json::json;
use taskies_crypto::list_group;

use crate::domains::sharing::{KeyStep, NewMember, Role, list_of};
use crate::domains::sync::{Change, Kind, SyncService};
use crate::testing::e2ee;
use crate::testing::sharing::{Device, REPLACED, World, at, list, refusal, rule, sealed, task};

impl World {
    /// Each editor sees the first joined list. Only a change originating there may affect it.
    pub async fn checks_origins(&mut self, encrypted: bool) {
        self.seed_origins(encrypted).await;
        let home = (self.owner, "home");
        let away = (self.stranger, "club");
        for (user, order) in [(self.editor, [home, away]), (self.viewer, [away, home])] {
            for (owner, name) in order {
                let member = NewMember {
                    user,
                    role: Role::Editor,
                    invited_as: "editor".to_owned(),
                };
                self.sharing
                    .invite(owner, name, member, KeyStep::none())
                    .await
                    .expect("invite");
                let open = self.sharing.invitations(user, 0).await.expect("open");
                self.accept(user, open[0].id).await.expect("join");
            }
            let mut editor = Device::new(user);
            editor.sync(self, Vec::new()).await;
            let [(_, first), (_, second)] = order;
            let visible = editor.get(Kind::Tasks, "milk").expect("task").clone();
            assert_eq!(list_of(Kind::Tasks, &visible), Some(first));
            let mut originals = [Device::new(self.owner), Device::new(self.stranger)];
            for device in &mut originals {
                device.sync(self, Vec::new()).await;
            }
            let edit = |name| {
                if encrypted {
                    let owner = if name == "home" {
                        self.owner
                    } else {
                        self.stranger
                    };
                    at(sealed(owner, Kind::Tasks, "milk", name, "Edited", None), 50)
                } else {
                    task("milk", name, &json!({"title":"Edited"}), 50)
                }
            };
            let mut missing_origin = edit(first);
            missing_origin.base = Some(editor.records[&(Kind::Tasks, "milk".to_owned())].1);
            let mut delete = missing_origin.clone();
            delete.data = None;
            let mut changes = [edit(second), edit(first), delete];
            for change in &mut changes {
                change.source_list = Some(second.to_owned());
            }
            for change in changes.into_iter().chain([missing_origin]) {
                let synced = editor.sync(self, vec![change]).await;
                assert!(!refusal(&synced).is_empty());
                let current = synced.rejected[0].current.as_ref().expect("current copy");
                assert_eq!(current.data.as_ref(), Some(&visible));
            }
            for mut device in originals {
                let before = device.records.clone();
                device.sync(self, Vec::new()).await;
                assert_eq!(device.records, before, "both owners kept every record");
            }
            // Sequence changes on join must not invalidate an ordinary offline edit.
            let mut offline = edit(first);
            offline.base = Some(0);
            offline.source_list = Some(first.to_owned());
            let ack = editor.sync(self, vec![offline.clone()]).await;
            assert_eq!(ack.accepted.len(), 1);
            offline.base = Some(ack.accepted[0].seq);
            self.revealed_copy(&mut editor, order, offline).await;
        }
    }

    async fn seed_origins(&mut self, encrypted: bool) {
        if encrypted {
            self.sync = SyncService::new(self.records.clone()).vaults(self.vaults.clone());
            for user in [self.owner, self.stranger, self.editor, self.viewer] {
                self.vaults.0.lock().expect("vault").insert(user);
                self.enter(user, &list_group(&self.owner.to_string(), "home"));
                self.enter(user, &list_group(&self.stranger.to_string(), "club"));
            }
            for (user, name) in [(self.owner, "home"), (self.stranger, "club")] {
                let rows = vec![
                    sealed(user, Kind::Projects, name, name, name, Some("private")),
                    sealed(user, Kind::Tasks, "milk", name, name, Some("private")),
                ];
                let synced = self.sync.sync(user, 0, rows).await.expect("seed");
                assert_eq!(synced.accepted.len(), 2, "{:?}", synced.rejected);
            }
        } else {
            let rows = vec![list("club", "Club"), task("milk", "club", &json!({}), 1)];
            let synced = self.sync.sync(self.stranger, 0, rows).await.expect("seed");
            assert_eq!(synced.accepted.len(), 2);
        }
    }

    /// The original copy goes away while the member is offline. The other
    /// owner's copy becomes visible, but pending edits still belong to the first.
    async fn revealed_copy(
        &self,
        editor: &mut Device,
        order: [(uuid::Uuid, &str); 2],
        mut pending: Change,
    ) {
        let [(first, _), (second, list)] = order;
        let mut original = Device::new(first);
        let mut other = Device::new(second);
        original.sync(self, Vec::new()).await;
        other.sync(self, Vec::new()).await;
        let before = other.records.clone();
        let data = original.get(Kind::Tasks, "milk").expect("original").clone();
        let gone = original.delete(Kind::Tasks, "milk", 100);
        assert_eq!(original.sync(self, vec![gone]).await.accepted.len(), 1);

        pending.updated_at = 110;
        let mut deletion = pending.clone();
        deletion.data = None;
        for change in [pending, deletion] {
            let synced = editor.sync(self, vec![change]).await;
            assert!(!refusal(&synced).is_empty());
            let visible = editor.get(Kind::Tasks, "milk").expect("other copy");
            assert_eq!(list_of(Kind::Tasks, visible), Some(list));
        }
        other.sync(self, Vec::new()).await;
        assert_eq!(other.records, before, "the other owner kept the whole list");

        // Restore this owner's copy before checking the reverse order of joining.
        let restore = Change {
            kind: "tasks".to_owned(),
            id: "milk".to_owned(),
            data: Some(data),
            source_list: None,
            updated_at: 120,
            base: None,
        };
        assert_eq!(original.sync(self, vec![restore]).await.accepted.len(), 1);
    }
}

impl World {
    pub async fn checks_private_group(&mut self) {
        self.sync = SyncService::new(self.records.clone()).vaults(self.vaults.clone());
        let group = list_group(&self.owner.to_string(), "books");
        for user in [self.owner, self.viewer] {
            self.vaults.0.lock().expect("vault").insert(user);
            self.enter(user, &group);
        }
        let mut owner = Device::new(self.owner);
        let mut viewer = Device::new(self.viewer);
        let project = sealed(
            self.owner,
            Kind::Projects,
            "books",
            "books",
            "Books",
            Some("mine"),
        );
        let task = sealed(
            self.owner,
            Kind::Tasks,
            "read",
            "books",
            "Read",
            Some("mine"),
        );
        let mut account_only = project.clone();
        account_only.data = Some(e2ee::envelope("projects", "books", &json!({"id":"books"})));
        assert_eq!(rule(&owner.sync(self, vec![account_only]).await), REPLACED);
        assert_eq!(
            rule(&viewer.sync(self, vec![project.clone()]).await),
            REPLACED
        );

        let saved = owner.sync(self, vec![project.clone(), task.clone()]).await;
        assert_eq!(saved.accepted.len(), 2, "{:?}", saved.rejected);
        let mut second = Device::new(self.owner);
        let private = second.sync(self, Vec::new()).await;
        assert!(private.shares.expect("shares").is_empty());
        assert_eq!(second.get(Kind::Projects, "books"), project.data.as_ref());
        assert_eq!(second.get(Kind::Tasks, "read"), task.data.as_ref());

        self.check_viewer_invitation(&mut viewer, &group, &project, &task)
            .await;
        owner.sync(self, Vec::new()).await;
        assert_eq!(owner.get(Kind::Projects, "books"), project.data.as_ref());
        assert_eq!(owner.get(Kind::Tasks, "read"), task.data.as_ref());
    }

    async fn check_viewer_invitation(
        &self,
        viewer: &mut Device,
        group: &str,
        project: &Change,
        task: &Change,
    ) {
        let member = NewMember {
            user: self.viewer,
            role: Role::Viewer,
            invited_as: "viewer".into(),
        };
        self.sharing
            .invite(self.owner, "books", member, KeyStep::none())
            .await
            .expect("invite");
        viewer.sync(self, Vec::new()).await;
        assert!(viewer.records.is_empty());
        let open = self
            .sharing
            .invitations(self.viewer, 0)
            .await
            .expect("open");
        self.accept(self.viewer, open[0].id).await.expect("accept");
        let joined = viewer.sync(self, Vec::new()).await;
        let shares = joined.shares.expect("joined");
        assert_eq!(shares.len(), 1);
        assert_eq!(shares[0].group.as_deref(), Some(group));
        assert_eq!(shares[0].role, Role::Viewer);
        for (kind, change) in [(Kind::Projects, project), (Kind::Tasks, task)] {
            let row = viewer.get(kind, &change.id).expect("visible");
            assert_eq!(
                row["shared"],
                change.data.as_ref().expect("sealed")["shared"]
            );
            assert!(row.get("own").is_none());
        }
        let mut edit = at(task.clone(), 20);
        edit.source_list = Some("books".into());
        assert_eq!(
            refusal(&viewer.sync(self, vec![edit]).await),
            "You can only view this list."
        );
    }
}
