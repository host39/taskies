//! Recurrence in words, and the presets of the "Does not repeat" menu.

use jiff::civil::{Date, Weekday};
use serde::{Deserialize, Serialize};

use crate::model::{Due, Recurrence};
use crate::recurrence::rule::{ByDay, Frequency, Rule, Until};

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

fn short_weekday(weekday: Weekday) -> &'static str {
    match weekday {
        Weekday::Monday => "Mon",
        Weekday::Tuesday => "Tue",
        Weekday::Wednesday => "Wed",
        Weekday::Thursday => "Thu",
        Weekday::Friday => "Fri",
        Weekday::Saturday => "Sat",
        Weekday::Sunday => "Sun",
    }
}

fn long_weekday(weekday: Weekday) -> &'static str {
    match weekday {
        Weekday::Monday => "Monday",
        Weekday::Tuesday => "Tuesday",
        Weekday::Wednesday => "Wednesday",
        Weekday::Thursday => "Thursday",
        Weekday::Friday => "Friday",
        Weekday::Saturday => "Saturday",
        Weekday::Sunday => "Sunday",
    }
}

fn month_name(date: Date) -> &'static str {
    let index = usize::try_from(date.month() - 1).unwrap_or_default();
    MONTHS.get(index).copied().unwrap_or_default()
}

/// "first" to "fifth", and "last", "second to last" for negative ordinals.
fn ordinal(nth: i8) -> String {
    const WORDS: [&str; 5] = ["first", "second", "third", "fourth", "fifth"];
    let word = |n: i8| {
        WORDS
            .get(usize::from(n.unsigned_abs()).saturating_sub(1))
            .copied()
            .unwrap_or("next")
    };
    match nth {
        -1 => "last".to_owned(),
        n if n < 0 => format!("{} to last", word(n)),
        n => word(n).to_owned(),
    }
}

fn unit(frequency: Frequency) -> &'static str {
    match frequency {
        Frequency::Minutely => "minute",
        Frequency::Hourly => "hour",
        Frequency::Daily => "day",
        Frequency::Weekly => "week",
        Frequency::Monthly => "month",
        Frequency::Yearly => "year",
    }
}

fn month_days(days: &[i8]) -> String {
    let words: Vec<String> = days
        .iter()
        .map(|day| match day {
            -1 => "the last day".to_owned(),
            d if *d < 0 => format!("{} days before the end", -d - 1),
            d => format!("day {d}"),
        })
        .collect();
    words.join(", ")
}

fn by_days(days: &[ByDay]) -> String {
    let words: Vec<String> = days
        .iter()
        .map(|day| match day.nth {
            0 => format!("every {}", long_weekday(day.weekday)),
            nth => format!("the {} {}", ordinal(nth), long_weekday(day.weekday)),
        })
        .collect();
    words.join(", ")
}

/// " on ..." for rules that pick days, using the due date when the rule itself names none.
fn days(rule: &Rule, due: Option<Due>) -> Option<String> {
    let date = due.map(|due| due.date);
    match rule.frequency {
        Frequency::Weekly if !rule.by_day.is_empty() => {
            let names: Vec<&str> = rule
                .by_day
                .iter()
                .map(|day| short_weekday(day.weekday))
                .collect();
            Some(names.join(", "))
        }
        Frequency::Weekly => date.map(|date| short_weekday(date.weekday()).to_owned()),
        Frequency::Monthly if !rule.by_day.is_empty() => {
            let text = by_days(&rule.by_day);
            if rule.by_month_day.is_empty() {
                Some(text)
            } else {
                Some(format!(
                    "{text} that falls on {}",
                    month_days(&rule.by_month_day)
                ))
            }
        }
        Frequency::Monthly if !rule.by_month_day.is_empty() => Some(month_days(&rule.by_month_day)),
        Frequency::Monthly => date.map(|date| format!("day {}", date.day())),
        Frequency::Yearly => date.map(|date| format!("{} {}", date.day(), month_name(date))),
        _ => None,
    }
}

fn until(value: Until) -> String {
    let date = value.date();
    format!("{} {} {}", date.day(), month_name(date), date.year())
}

/// The rule in English, for example "Every 2 weeks on Mon, Thu", "Every month on the second
/// Tuesday", "Every 4 weeks after completion", "Every day, 5 times". `due` fills in the day for
/// rules that repeat on the due date's day ("Every year on 29 Feb").
pub fn describe(recurrence: &Recurrence, due: Option<Due>) -> String {
    let Ok(rule) = Rule::parse(&recurrence.rule) else {
        return recurrence.rule.clone();
    };
    let unit = unit(rule.frequency);
    let mut text = if rule.interval == 1 {
        format!("Every {unit}")
    } else {
        format!("Every {} {unit}s", rule.interval)
    };
    if let Some(days) = days(&rule, due) {
        text.push_str(" on ");
        text.push_str(&days);
    }
    if recurrence.from_completion {
        text.push_str(" after completion");
    }
    match (rule.count, rule.until) {
        (Some(1), _) => text.push_str(", once"),
        (Some(count), _) => text.push_str(&format!(", {count} times")),
        (None, Some(value)) => text.push_str(&format!(" until {}", until(value))),
        (None, None) => {}
    }
    text
}

/// One entry of the "Does not repeat" menu.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Preset {
    /// What the menu shows, for example "Every month on the first Friday".
    pub label: String,
    pub recurrence: Recurrence,
}

fn preset(rule: &Rule, due: Due) -> Preset {
    let recurrence = Recurrence {
        rule: rule.to_string(),
        from_completion: false,
    };
    Preset {
        label: describe(&recurrence, Some(due)),
        recurrence,
    }
}

/// The repeat presets for a task due on `due` (today when it has no due date yet), as Tasks.org
/// offers them: daily, weekly on that weekday, monthly on that day, yearly on that date, and for
/// monthly also the nth weekday, the last such weekday when the date is in the month's last
/// week, and the last day when it is the month's last day.
pub fn presets(due: Due) -> Vec<Preset> {
    let date = due.date;
    let mut rules = vec![
        Rule::every(Frequency::Daily, 1),
        Rule::every(Frequency::Weekly, 1),
    ];
    let mut monthly = Rule::every(Frequency::Monthly, 1);
    // From day 29 on, name the day so that 31 January, 28 February, 31 March keeps returning to
    // the 31st instead of drifting to the 28th.
    if date.day() > 28 {
        monthly.by_month_day = vec![date.day()];
    }
    rules.push(monthly);
    let nth = (date.day() - 1) / 7 + 1;
    if nth <= 4 {
        let mut weekday = Rule::every(Frequency::Monthly, 1);
        weekday.by_day = vec![ByDay {
            weekday: date.weekday(),
            nth,
        }];
        rules.push(weekday);
    }
    if date.days_in_month() - date.day() < 7 {
        let mut last = Rule::every(Frequency::Monthly, 1);
        last.by_day = vec![ByDay {
            weekday: date.weekday(),
            nth: -1,
        }];
        rules.push(last);
    }
    if date == date.last_of_month() {
        let mut last = Rule::every(Frequency::Monthly, 1);
        last.by_month_day = vec![-1];
        rules.push(last);
    }
    rules.push(Rule::every(Frequency::Yearly, 1));
    rules.iter().map(|rule| preset(rule, due)).collect()
}
