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

#[test]
fn tool_deletions_match_the_domain_fixture() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../domain/tests/fixtures/deletion.json"))
            .expect("deletion fixture");
    let records: Vec<_> = fixture["rows"]
        .as_object()
        .expect("records by kind")
        .iter()
        .flat_map(|(kind, rows)| {
            rows.as_array().expect("records").iter().map(|row| Record {
                kind: kind.clone(),
                id: row["id"].as_str().expect("record id").to_owned(),
                data: Some(row.clone()),
                joined: false,
            })
        })
        .collect();
    for case in fixture["cases"].as_array().expect("deletion cases") {
        let name = format!("delete_{}", case["kind"].as_str().expect("deletion kind"));
        let (_, puts) = call(&records, &name, json!({ "id": case["id"] }), 3, &mut || {
            panic!("deleting allocates no new records")
        })
        .expect("tool call succeeds")
        .expect("deletion tool");
        let mut removed = Vec::new();
        let mut labels = serde_json::Map::new();
        for put in puts {
            if let Some(data) = put.data {
                assert_eq!(put.kind, "tasks");
                labels.insert(put.id, data["labels"].clone());
            } else {
                removed.push(format!("{}:{}", put.kind, put.id));
            }
        }
        removed.sort();
        assert_eq!(json!(removed), case["deleted"], "{}", case["id"]);
        assert_eq!(
            json!(labels),
            case.get("labelChanges")
                .cloned()
                .unwrap_or_else(|| json!({}))
        );
    }
}
