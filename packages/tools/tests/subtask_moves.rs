use serde_json::{Value, json};
use taskies_tools::{Record, call_synced};

fn row(kind: &str, id: &str, fields: Value) -> Record {
    let mut data = json!({"id": id, "createdAt": 1, "updatedAt": 1});
    data.as_object_mut()
        .expect("record")
        .extend(fields.as_object().expect("fields").clone());
    Record {
        kind: kind.to_owned(),
        id: id.to_owned(),
        data: Some(data),
        joined: false,
    }
}

#[test]
fn moving_a_subtask_outside_its_parent_requires_explicit_detachment() {
    let records = [
        row("projects", "home", json!({"name": "Home"})),
        row("projects", "work", json!({"name": "Work"})),
        row(
            "sections",
            "later",
            json!({"name": "Later", "projectId": "home"}),
        ),
        row(
            "tasks",
            "parent",
            json!({"title": "Parent", "projectId": "home"}),
        ),
        row(
            "tasks",
            "child",
            json!({"title": "Child", "projectId": "home", "parentId": "parent"}),
        ),
        row(
            "tasks",
            "grandchild",
            json!({"title": "Grandchild", "projectId": "home", "parentId": "child"}),
        ),
    ];
    let run = |input| {
        call_synced(&records, "update_task", input, 2, &mut || {
            panic!("moving existing tasks does not create IDs")
        })
    };
    for (field, destination, expected_project, expected_section) in [
        ("projectId", "work", "work", Value::Null),
        ("sectionId", "later", "home", json!("later")),
    ] {
        let mut input = json!({"id": "child"});
        input[field] = json!(destination);
        let error = run(input.clone()).expect_err("a subtask cannot silently stay with its parent");
        assert!(error.to_string().contains("parentId: null"));

        input["parentId"] = Value::Null;
        let (_, writes) = run(input)
            .expect("explicitly detach the subtask")
            .expect("update task tool");
        let [child, grandchild] = &writes[..] else {
            panic!("move the subtask and its descendant")
        };
        for put in [child, grandchild] {
            let data = put.data.as_ref().expect("moved task");
            assert_eq!(data["projectId"], expected_project);
            assert_eq!(data["sectionId"], expected_section);
        }
        assert_eq!(child.data.as_ref().expect("child")["parentId"], Value::Null);
        assert_eq!(
            grandchild.data.as_ref().expect("grandchild")["parentId"],
            "child"
        );
    }
}
