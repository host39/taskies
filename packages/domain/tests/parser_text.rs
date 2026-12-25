use jiff::civil::{Date, Time};
use taskies_domain::defaults::Catalog;
use taskies_domain::{filter, quickadd, recurrence};

#[test]
fn invalid_weekdays_and_dates_return_validation_errors() {
    for suffix in ["fé", "金曜", "🎨", "ñ", "२"] {
        let rules = [
            format!("FREQ=WEEKLY;BYDAY={suffix}"),
            format!("FREQ=MONTHLY;BYDAY=2{suffix}"),
            format!("FREQ=DAILY;UNTIL=2030022{suffix}"),
        ];
        for rule in rules {
            assert!(recurrence::parse_rrule(&rule).is_err(), "{rule}");
        }
        assert!(filter::parse(&format!("due:2030-02-{suffix}")).is_err());
    }
}

#[test]
fn parsers_accept_arbitrary_unicode_without_panicking() {
    let catalog = Catalog {
        projects: &[],
        sections: &[],
        labels: &[],
    };
    let options = quickadd::Options {
        today: Date::constant(2030, 2, 20),
        now: Time::constant(12, 0, 0, 0),
        project_id: None,
        ignore: &[],
        joined_projects: &[],
    };
    let snippets = [
        'a', '2', ':', '(', ' ', '+', '-', 'é', '火', '🌍', '\u{0301}',
    ];
    let mut seed = 43_u64;
    for _ in 0..512 {
        let text: String = (0..20)
            .map(|_| {
                seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
                snippets[((seed >> 32) % snippets.len() as u64) as usize]
            })
            .collect();
        let _ = filter::parse(&text);
        let _ = filter::parse(&format!("due:{text}"));
        let _ = recurrence::parse_rrule(&format!("FREQ=DAILY;UNTIL={text}"));
        let _ = recurrence::parse_rrule(&format!("FREQ=WEEKLY;BYDAY={text}"));
        let parsed = quickadd::parse(&text, catalog, &options);
        let length = text.chars().count();
        assert!(parsed.tokens.iter().all(|token| token.end <= length));
    }
}
