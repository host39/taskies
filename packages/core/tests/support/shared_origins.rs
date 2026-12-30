//! Storage-independent shared-write checks, used by the memory and PostgreSQL suites.

use serde_json::json;
use taskies_crypto::list_group;

use crate::domains::sharing::{KeyStep, NewMember, Role, list_of};
use crate::domains::sync::{Change, Kind};
use crate::testing::sharing::{Device, World, at, list, refusal, sealed, task};

impl World {
    /// Each editor sees the first joined list. Only a change originating there may affect it.
    pub async fn checks_origins(&self, encrypted: bool) {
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
                let open = self.sharing.invitations(user).await.expect("open");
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

    async fn seed_origins(&self, encrypted: bool) {
        if encrypted {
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
