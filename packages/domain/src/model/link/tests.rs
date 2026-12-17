use super::*;

fn link(server: &str) -> Link {
    Link {
        app: LinkApp::Habits,
        server: server.into(),
        id: "walk".into(),
    }
}

#[test]
fn only_canonical_peer_bases() {
    for server in [
        "https://habits.example.org",
        "https://example.org/habits",
        "http://localhost:3000",
        "http://[::1]:4000",
    ] {
        assert!(Link::check(&[link(server)]).is_ok(), "{server}");
    }
    for server in [
        "",
        "http://example.org",
        "file:///habits",
        "https://a@b",
        "https://a:b@c",
        "https://host/",
        "https://host?key=value",
        "https://host#fragment",
        "https://host/../app",
        "https://host:443",
        "https://HOST",
        "https://a\\b",
    ] {
        assert!(Link::check(&[link(server)]).is_err(), "{server}");
    }
    assert!(Link::check(&[link(&format!("https://example.org/{}", "x".repeat(2048)))]).is_err());
}

#[test]
fn bounded_distinct_references() {
    let first = link("https://example.org");
    let mut links = vec![first.clone()];
    assert!(Link::check(&[]).is_ok());
    for id in ["", "  ", "a\nb", &"x".repeat(201)] {
        links[0].id = id.into();
        assert!(Link::check(&links).is_err());
    }
    links[0].id = "é".repeat(200);
    assert!(Link::check(&links).is_ok());
    links.extend((1..32).map(|id| Link {
        id: id.to_string(),
        ..first.clone()
    }));
    assert!(Link::check(&links).is_ok());
    links.push(first.clone());
    assert!(Link::check(&links).is_err());
    assert!(Link::check(&[first.clone(), first]).is_err());
}
