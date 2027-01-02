use serde_json::json;
use taskies_tools::{Record, ToolError, call, call_synced};

#[test]
fn deleting_a_project_requires_ownership_of_its_entire_tree() {
    let project = |id: &str, parent: Option<&str>, joined| Record {
        kind: "projects".into(),
        id: id.into(),
        data: Some(json!({
            "id": id, "name": id, "parentId": parent, "createdAt": 1, "updatedAt": 1
        })),
        joined,
    };
    let records = [
        project("root", None, false),
        project("branch", Some("root"), false),
        project("shared", Some("branch"), true),
    ];
    let mut ids = || panic!("deleting allocates no new records");
    for id in ["root", "shared"] {
        let arguments = json!({ "id": id });
        for result in [
            call(&records, "delete_project", arguments.clone(), 2, &mut ids),
            call_synced(&records, "delete_project", arguments, 2, &mut ids),
        ] {
            assert!(
                matches!(result, Err(ToolError::Rule { code, .. }) if code == "SHARED_PROJECT")
            );
        }
    }
}
