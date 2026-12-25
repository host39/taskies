use serde_json::json;
use taskies_tools::Output;
use taskies_tools::rpc::{Access, Call, Outcome, RECORD_NOTICE, answer, list};

#[test]
fn shared_record_context_is_present_for_tools_and_resources() {
    for tool in list(Access::Full) {
        assert_eq!(tool["annotations"]["openWorldHint"], true);
        assert!(
            tool["description"]
                .as_str()
                .expect("description")
                .contains(RECORD_NOTICE)
        );
    }
    for resource in [None, Some("taskies://today".to_owned())] {
        let field = if resource.is_some() {
            "contents"
        } else {
            "content"
        };
        let request = Call {
            id: json!(1),
            name: "list_projects".into(),
            arguments: json!({}),
            resource,
        };
        let output = Output {
            text: "Team planning".into(),
            data: json!({}),
        };
        let response = answer(request, Outcome::Done(output));
        let text = response["result"][field][0]["text"].as_str().expect("text");
        assert!(text.contains("Team planning"));
        assert!(text.contains(RECORD_NOTICE));
    }
}
