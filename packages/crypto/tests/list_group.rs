use taskies_crypto::list_group;

#[test]
fn the_list_group_identifier_is_stable_across_clients() {
    let owner = "0beae036-d10b-41ed-940d-3e5ff2697fee";
    let list = "4124e322-1f63-4d38-9ceb-e51ce9485ded";

    assert_eq!(
        list_group(owner, list),
        "a87e191e-cecf-80dd-ac46-06d4f92039c5"
    );
    assert_ne!(list_group(list, owner), list_group(owner, list));
    assert_ne!(
        list_group("one", "two-three"),
        list_group("one-two", "three")
    );
}
