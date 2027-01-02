use jiff::civil::{Date, Time, date, time};

use crate::defaults::Catalog;
use crate::filter::fixtures::{label, project, section};
use crate::model::{Due, Label, Project, Recurrence, Section};
use crate::quickadd::{Kind, Options, QuickAdd, Span, Token, parse};

/// Friday 4 December 2026, at noon.
const TODAY: Date = date(2026, 12, 4);
const NOON: Time = time(12, 0, 0, 0);

struct Data {
    projects: Vec<Project>,
    sections: Vec<Section>,
    labels: Vec<Label>,
}

fn data() -> Data {
    Data {
        projects: vec![
            project("inbox", "Inbox", None, 0.0),
            project("home", "Home", None, 1.0),
            project("work", "Work", None, 2.0),
            project("work-ops", "Work Ops", None, 3.0),
        ],
        sections: vec![
            section("errands", "home", "Errands", 0.0),
            section("next", "work", "Next Up", 0.0),
            section("ops-next", "work-ops", "Next Up", 0.0),
        ],
        labels: vec![
            label("bills", "bills", 0.0),
            label("deep", "deep work", 1.0),
        ],
    }
}

fn run_with(text: &str, ignore: &[Span], project_id: Option<&str>) -> QuickAdd {
    let data = data();
    let catalog = Catalog {
        projects: &data.projects,
        sections: &data.sections,
        labels: &data.labels,
    };
    let options = Options {
        today: TODAY,
        now: NOON,
        project_id,
        ignore,
        joined_projects: &[],
    };
    parse(text, catalog, &options)
}

fn run(text: &str) -> QuickAdd {
    run_with(text, &[], None)
}

fn title(found: &QuickAdd) -> &str {
    found.fields.title.as_deref().unwrap_or_default()
}

fn due(found: &QuickAdd) -> Option<Due> {
    found.fields.due.flatten()
}

fn rule(found: &QuickAdd) -> Option<Recurrence> {
    found.fields.recurrence.clone().flatten()
}

/// The text of each token.
fn pieces(text: &str, found: &QuickAdd) -> Vec<(Kind, String)> {
    let chars: Vec<char> = text.chars().collect();
    found
        .tokens
        .iter()
        .map(|token| (token.kind, chars[token.start..token.end].iter().collect()))
        .collect()
}

#[test]
fn reads_the_rent_example() {
    let text = "Pay rent every month on the 1st #Home @bills p1";
    let found = run(text);
    assert_eq!(title(&found), "Pay rent");
    assert_eq!(found.fields.project_id.as_deref(), Some("home"));
    assert_eq!(found.fields.labels, Some(vec!["bills".to_owned()]));
    assert_eq!(found.fields.priority, Some(1));
    assert_eq!(
        rule(&found),
        Some(Recurrence {
            rule: "FREQ=MONTHLY;BYMONTHDAY=1".to_owned(),
            from_completion: false,
        })
    );
    // The series starts on the next 1st.
    assert_eq!(due(&found), Some(Due::day(date(2027, 1, 1))));
    assert_eq!(
        pieces(text, &found),
        vec![
            (Kind::Recurrence, "every month on the 1st".to_owned()),
            (Kind::Project, "#Home".to_owned()),
            (Kind::Label, "@bills".to_owned()),
            (Kind::Priority, "p1".to_owned()),
        ]
    );
}

#[test]
fn reads_a_date_and_a_time() {
    let text = "Call mom tomorrow 6pm";
    let found = run(text);
    assert_eq!(title(&found), "Call mom");
    assert_eq!(
        due(&found),
        Some(Due::at(date(2026, 12, 5), time(18, 0, 0, 0)))
    );
    assert_eq!(
        pieces(text, &found),
        vec![
            (Kind::Date, "tomorrow".to_owned()),
            (Kind::Time, "6pm".to_owned())
        ]
    );
}

#[test]
fn reads_relative_dates() {
    let cases = [
        ("today", TODAY),
        ("tod", TODAY),
        ("tomorrow", date(2026, 12, 5)),
        ("tmr", date(2026, 12, 5)),
        ("tmrw", date(2026, 12, 5)),
        ("monday", date(2026, 12, 7)),
        ("mon", date(2026, 12, 7)),
        ("friday", date(2026, 12, 11)),
        ("next monday", date(2026, 12, 7)),
        ("this friday", TODAY),
        ("on sat", date(2026, 12, 5)),
        ("next week", date(2026, 12, 7)),
        ("next month", date(2027, 1, 1)),
        ("in 3 days", date(2026, 12, 7)),
        ("in a week", date(2026, 12, 11)),
        ("in 2 months", date(2027, 2, 4)),
        ("weekend", date(2026, 12, 5)),
    ];
    for (phrase, expected) in cases {
        let found = run(&format!("Do it {phrase}"));
        assert_eq!(due(&found), Some(Due::day(expected)), "{phrase}");
        assert_eq!(title(&found), "Do it", "{phrase}");
    }
}

#[test]
fn reads_calendar_dates() {
    let cases = [
        ("dec 24", date(2026, 12, 24)),
        ("December 24th", date(2026, 12, 24)),
        ("24 dec", date(2026, 12, 24)),
        ("24th of December", date(2026, 12, 24)),
        ("24/12", date(2026, 12, 24)),
        ("12/24", date(2026, 12, 24)),
        ("24/12/2027", date(2027, 12, 24)),
        ("2026-12-24", date(2026, 12, 24)),
        ("may 3", date(2027, 5, 3)),
        ("jan 2 2028", date(2028, 1, 2)),
        // A date earlier in the year means next year.
        ("dec 1", date(2027, 12, 1)),
        ("on dec 24", date(2026, 12, 24)),
    ];
    for (phrase, expected) in cases {
        let found = run(&format!("Gift {phrase}"));
        assert_eq!(due(&found), Some(Due::day(expected)), "{phrase}");
        assert_eq!(title(&found), "Gift", "{phrase}");
    }
}

#[test]
fn reads_times() {
    let cases = [
        ("5pm", time(17, 0, 0, 0)),
        ("5:30pm", time(17, 30, 0, 0)),
        ("5 pm", time(17, 0, 0, 0)),
        ("17:00", time(17, 0, 0, 0)),
        ("at 9", time(9, 0, 0, 0)),
        ("at 21", time(21, 0, 0, 0)),
        ("at 12am", time(0, 0, 0, 0)),
        ("12pm", time(12, 0, 0, 0)),
        ("noon", time(12, 0, 0, 0)),
    ];
    for (phrase, expected) in cases {
        let found = run(&format!("Meet tomorrow {phrase}"));
        assert_eq!(
            due(&found),
            Some(Due::at(date(2026, 12, 5), expected)),
            "{phrase}"
        );
        assert_eq!(title(&found), "Meet", "{phrase}");
    }
}

#[test]
fn a_time_alone_is_today_or_tomorrow_once_passed() {
    assert_eq!(
        due(&run("Stretch 5pm")),
        Some(Due::at(TODAY, time(17, 0, 0, 0)))
    );
    assert_eq!(
        due(&run("Stretch 9am")),
        Some(Due::at(date(2026, 12, 5), time(9, 0, 0, 0)))
    );
}

#[test]
fn reads_repeats() {
    let cases = [
        ("every day", "FREQ=DAILY", false),
        ("daily", "FREQ=DAILY", false),
        ("every weekday", "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", false),
        ("every mon, thu", "FREQ=WEEKLY;BYDAY=MO,TH", false),
        ("every mon,thu", "FREQ=WEEKLY;BYDAY=MO,TH", false),
        ("every monday and friday", "FREQ=WEEKLY;BYDAY=MO,FR", false),
        ("every 2 weeks", "FREQ=WEEKLY;INTERVAL=2", false),
        ("every other month", "FREQ=MONTHLY;INTERVAL=2", false),
        ("every month on the 1st", "FREQ=MONTHLY;BYMONTHDAY=1", false),
        ("every 15th", "FREQ=MONTHLY;BYMONTHDAY=15", false),
        (
            "every month on the last day",
            "FREQ=MONTHLY;BYMONTHDAY=-1",
            false,
        ),
        ("every week on sun", "FREQ=WEEKLY;BYDAY=SU", false),
        ("every! 4 weeks", "FREQ=WEEKLY;INTERVAL=4", true),
        ("every 3 hours", "FREQ=HOURLY;INTERVAL=3", false),
        ("every year", "FREQ=YEARLY", false),
    ];
    for (phrase, expected, from_completion) in cases {
        let found = run(&format!("Water plants {phrase}"));
        assert_eq!(
            rule(&found),
            Some(Recurrence {
                rule: expected.to_owned(),
                from_completion
            }),
            "{phrase}"
        );
        assert_eq!(title(&found), "Water plants", "{phrase}");
    }
}

#[test]
fn a_repeat_starts_on_its_first_day() {
    // Friday: every weekday starts today, every mon, thu on Monday.
    assert_eq!(due(&run("Standup every weekday")), Some(Due::day(TODAY)));
    assert_eq!(
        due(&run("Gym every mon, thu")),
        Some(Due::day(date(2026, 12, 7)))
    );
    assert_eq!(
        due(&run("Standup every weekday at 9")),
        Some(Due::at(TODAY, time(9, 0, 0, 0)))
    );
    // A date in the text anchors the series.
    assert_eq!(
        due(&run("Gym every 2 weeks dec 10")),
        Some(Due::day(date(2026, 12, 10)))
    );
}

#[test]
fn reads_a_start_date() {
    let text = "Taxes start dec 20 due jan 31";
    let found = run(text);
    assert_eq!(found.fields.start, Some(Some(Due::day(date(2026, 12, 20)))));
    assert_eq!(due(&found), Some(Due::day(date(2027, 1, 31))));
    assert_eq!(title(&found), "Taxes due");
    let found = run("Plan start tomorrow 9am");
    assert_eq!(
        found.fields.start,
        Some(Some(Due::at(date(2026, 12, 5), time(9, 0, 0, 0))))
    );
    assert_eq!(due(&found), None);
    // "Start" without a date is a word.
    let found = run("Start project");
    assert_eq!(found.fields.start, None);
    assert_eq!(title(&found), "Start project");
}

#[test]
fn projects_with_spaces_match_the_longest_name() {
    let found = run("Deploy #work ops now");
    assert_eq!(found.fields.project_id.as_deref(), Some("work-ops"));
    assert_eq!(title(&found), "Deploy now");
    let found = run("Deploy #Work now");
    assert_eq!(found.fields.project_id.as_deref(), Some("work"));
    // An unknown project stays in the title.
    let found = run("Read #nowhere");
    assert_eq!(found.fields.project_id, None);
    assert_eq!(title(&found), "Read #nowhere");
}

#[test]
fn sections_belong_to_the_project() {
    let found = run("Fix /next up #Work Ops");
    assert_eq!(found.fields.project_id.as_deref(), Some("work-ops"));
    assert_eq!(found.fields.section_id.as_deref(), Some("ops-next"));
    assert_eq!(title(&found), "Fix");
    // Without #Project, the view's project; without either, any project.
    let found = run_with("Fix /next up", &[], Some("work"));
    assert_eq!(found.fields.section_id.as_deref(), Some("next"));
    let found = run("Buy stamps /errands");
    assert_eq!(found.fields.section_id.as_deref(), Some("errands"));
    assert_eq!(found.fields.project_id.as_deref(), Some("home"));
    // A slash inside a word is not a section.
    assert_eq!(title(&run("Read and/or write")), "Read and/or write");
}

#[test]
fn labels_existing_and_new() {
    let found = run("Focus @deep work @Garden @garden @bills");
    assert_eq!(
        found.fields.labels,
        Some(vec!["deep".to_owned(), "bills".to_owned()])
    );
    assert_eq!(found.new_labels, vec!["Garden".to_owned()]);
    assert_eq!(title(&found), "Focus");
    // An address is not a label.
    assert_eq!(
        title(&run("Email bob@example.com")),
        "Email bob@example.com"
    );
}

#[test]
fn ambiguous_words_stay_in_the_title() {
    for text in [
        "Call May",
        "Read Sun Tzu",
        "Wed anniversary",
        "Mayday drill",
        "Todays news",
        "Pick up 3 boxes",
        "Put in 2 boxes",
        "Meet at the cafe",
        "Look at 9 dogs later",
        "Everyday carry",
        "every",
        "Feed p5",
        "Sat exam prep",
    ] {
        let found = run(text);
        let ok = text == "Look at 9 dogs later";
        if ok {
            // "at 9" is a time.
            continue;
        }
        assert_eq!(title(&found), text, "{text}");
        assert_eq!(found.tokens, Vec::<Token>::new(), "{text}");
    }
}

#[test]
fn only_the_first_of_each_counts() {
    let found = run("Plan p1 p2 today tomorrow");
    assert_eq!(found.fields.priority, Some(1));
    assert_eq!(due(&found), Some(Due::day(TODAY)));
    assert_eq!(title(&found), "Plan p2 tomorrow");
}

#[test]
fn ignored_ranges_stay_text() {
    let text = "Call mom tomorrow 6pm";
    let tomorrow = Span { start: 9, end: 17 };
    let found = run_with(text, &[tomorrow], None);
    assert_eq!(title(&found), "Call mom tomorrow");
    // The time alone: 6pm today.
    assert_eq!(due(&found), Some(Due::at(TODAY, time(18, 0, 0, 0))));
    assert_eq!(pieces(text, &found), vec![(Kind::Time, "6pm".to_owned())]);
}

#[test]
fn punctuation_is_tidied() {
    assert_eq!(
        title(&run("Call mom tomorrow, then dad")),
        "Call mom, then dad"
    );
    assert_eq!(title(&run("Call mom, tomorrow.")), "Call mom.");
    assert_eq!(
        due(&run("Call mom tomorrow.")),
        Some(Due::day(date(2026, 12, 5)))
    );
}

#[test]
fn punctuation_outside_a_removed_token_keeps_its_spacing() {
    assert_eq!(title(&run("Install .NET 8")), "Install .NET 8");
    assert_eq!(title(&run("Edit the ;cron file")), "Edit the ;cron file");
    assert_eq!(
        title(&run("Install .NET 8 tomorrow, then edit the ;cron file")),
        "Install .NET 8, then edit the ;cron file"
    );
    assert_eq!(title(&run("tomorrow .NET setup")), ".NET setup");
}

#[test]
fn offsets_count_characters() {
    let text = "Café ☕ tomorrow";
    let found = run(text);
    assert_eq!(
        found.tokens,
        vec![Token {
            kind: Kind::Date,
            start: 7,
            end: 15
        }]
    );
    assert_eq!(title(&found), "Café ☕");
}

#[test]
fn an_empty_text_has_no_fields() {
    let found = run("   ");
    assert_eq!(title(&found), "");
    assert_eq!(found.fields.due, None);
    assert!(found.tokens.is_empty());
}
