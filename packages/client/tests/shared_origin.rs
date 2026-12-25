use serde_json::json;
use taskies_client::records::Cache;
use taskies_tools::Put;

#[test]
fn moves_and_deletes_keep_the_joined_list_the_tool_read() {
    let mut cache = Cache::plain();
    cache
        .pull(&json!({
            "shares": [{"id":"home","role":"editor"}, {"id":"work","role":"owner"}],
            "pull":[
                {"kind":"tasks","id":"a","seq":1,"data":{"id":"a","projectId":"home","title":"First","createdAt":1,"updatedAt":1}},
                {"kind":"tasks","id":"b","seq":2,"data":{"id":"b","projectId":"work","title":"Second","createdAt":1,"updatedAt":2}},
                {"kind":"sections","id":"c","seq":3,"data":{"id":"c","projectId":"home","name":"Today","createdAt":1,"updatedAt":3}}
            ]
        }))
        .expect("loaded shared rows");
    let put = |kind: &str, id: &str, data| Put {
        kind: kind.to_owned(),
        id: id.to_owned(),
        data,
        updated_at: 4,
    };
    let puts = [
        put("tasks", "a", Some(json!({"id":"a","projectId":"work"}))),
        put("tasks", "b", None),
        put("sections", "c", None),
        put("tasks", "new", Some(json!({"id":"new","projectId":"home"}))),
    ];
    let changes = cache
        .changes(&puts, &mut |bytes: &mut [u8]| bytes.fill(2))
        .expect("push");
    assert_eq!(changes[0]["sourceList"], "home");
    assert!(changes[1].get("sourceList").is_none());
    assert_eq!(changes[2]["sourceList"], "home");
    assert!(changes[3].get("sourceList").is_none());
}
