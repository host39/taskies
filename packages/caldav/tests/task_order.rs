use taskies_caldav::{Mapping, read, write};

const VTODO: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:task\r\nSUMMARY:Task\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";

fn apple(order: &str) -> String {
    VTODO.replace(
        "END:VTODO",
        &format!("X-APPLE-SORT-ORDER:{order}\r\nEND:VTODO"),
    )
}

#[test]
fn preserves_a_fraction_between_adjacent_apple_orders() {
    let mapping = Mapping {
        project_id: "calendar".to_owned(),
        ..Mapping::default()
    };
    let left = apple("0").replace("UID:task", "UID:left");
    let right = apple("1").replace("UID:task", "UID:right");
    let old = apple("2");
    let tasks =
        [&left, &right, &old].map(|ics| read(ics, &mapping, None).expect("existing task").task);
    let changed = taskies_domain::tree::place_near(&tasks, "task", "right", false, 1)
        .expect("drop between adjacent tasks");
    let sent = write(Some(&old), &changed[0], &mapping).expect("moved task");
    let received = read(&sent, &mapping, None).expect("second device").task;
    assert!(sent.contains("X-APPLE-SORT-ORDER:1\r\n"));
    let mut device = [
        read(&left, &mapping, None).expect("left").task,
        read(&right, &mapping, None).expect("right").task,
        received.clone(),
    ];
    device.sort_by(|left, right| left.order.total_cmp(&right.order));
    assert_eq!(device.map(|task| task.id), ["left", "task", "right"]);
    assert_eq!(
        write(Some(&sent), &received, &mapping).expect("no changes"),
        sent
    );
}

#[test]
fn an_order_edit_syncs_for_an_import_without_an_apple_property() {
    let mapping = Mapping::default();
    let mut moved = read(VTODO, &mapping, None).expect("existing task").task;
    assert_eq!(
        write(Some(VTODO), &moved, &mapping).expect("untouched"),
        VTODO
    );
    moved.order = -0.5;
    let moved_ics = write(Some(VTODO), &moved, &mapping).expect("moved task");
    let received = read(&moved_ics, &mapping, None)
        .expect("second device")
        .task;
    assert_eq!(received.order, -0.5);

    moved.order = 0.0;
    let reset = write(Some(&moved_ics), &moved, &mapping).expect("reset");
    assert_eq!(
        read(&reset, &mapping, Some(&received))
            .expect("second device")
            .task
            .order,
        0.0
    );
}

#[test]
fn a_new_apple_client_order_overrides_an_older_fraction() {
    let mapping = Mapping::default();
    let task = read(&apple("0"), &mapping, None).expect("new task").task;
    let mut moved = task;
    moved.order = 0.5;
    let sent = write(None, &moved, &mapping).expect("fresh resource");
    assert_eq!(
        read(&sent, &mapping, None).expect("fresh task").task.order,
        0.5
    );
    let reordered = sent.replace("X-APPLE-SORT-ORDER:1", "X-APPLE-SORT-ORDER:7");
    let received = read(&reordered, &mapping, Some(&moved))
        .expect("third-party reorder")
        .task;
    assert_eq!(received.order, 7.0);
    assert_eq!(
        write(Some(&reordered), &received, &mapping).expect("untouched"),
        reordered
    );
}
