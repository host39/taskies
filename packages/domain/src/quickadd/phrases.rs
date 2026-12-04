//! Date, time and repeat phrases in English, Todoist style. Each parser reads words from the
//! start of a slice and returns how many words it used with the value, or `None`.

use jiff::ToSpan;
use jiff::civil::{Date, Time, Weekday};

use crate::quickadd::words::Word;
use crate::recurrence::{ByDay, Frequency, Rule};

const WEEKDAYS: [(&str, Weekday); 7] = [
    ("monday", Weekday::Monday),
    ("tuesday", Weekday::Tuesday),
    ("wednesday", Weekday::Wednesday),
    ("thursday", Weekday::Thursday),
    ("friday", Weekday::Friday),
    ("saturday", Weekday::Saturday),
    ("sunday", Weekday::Sunday),
];

/// Short weekday names that read as dates on their own.
const SHORT: [(&str, Weekday); 7] = [
    ("mon", Weekday::Monday),
    ("tue", Weekday::Tuesday),
    ("tues", Weekday::Tuesday),
    ("thu", Weekday::Thursday),
    ("thur", Weekday::Thursday),
    ("thurs", Weekday::Thursday),
    ("fri", Weekday::Friday),
];

/// Short weekday names that are also English words ("wed", "sat", "sun"): dates only after
/// `on`, `this`, `next`, `every` or `start`, or in a list of weekdays.
const AMBIGUOUS: [(&str, Weekday); 3] = [
    ("wed", Weekday::Wednesday),
    ("sat", Weekday::Saturday),
    ("sun", Weekday::Sunday),
];

const MONTHS: [&str; 12] = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
];

fn word(words: &[Word], index: usize) -> &str {
    words.get(index).map_or("", |word| word.core.as_str())
}

/// A weekday name; `loose` also accepts the ambiguous short names.
pub(crate) fn weekday(text: &str, loose: bool) -> Option<Weekday> {
    WEEKDAYS
        .iter()
        .chain(SHORT.iter())
        .chain(AMBIGUOUS.iter().filter(|_| loose))
        .find(|(name, _)| *name == text)
        .map(|(_, day)| *day)
}

/// 1 to 12 for a month name or its first three letters (and "sept").
fn month(text: &str) -> Option<i8> {
    if text.len() < 3 {
        return None;
    }
    MONTHS
        .iter()
        .position(|name| *name == text || (text.len() == 3 && name.starts_with(text)))
        .or_else(|| (text == "sept").then_some(8))
        .and_then(|index| i8::try_from(index + 1).ok())
}

/// A day of the month: `24`, `24th`, `1st`, `2nd`, `3rd`.
fn day_number(text: &str) -> Option<i8> {
    let digits = ["st", "nd", "rd", "th"]
        .iter()
        .find_map(|suffix| text.strip_suffix(suffix))
        .unwrap_or(text);
    if digits.is_empty() || digits.len() > 2 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok().filter(|day| (1..=31).contains(day))
}

fn year(text: &str) -> Option<i16> {
    if text.len() != 4 || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn number(text: &str) -> Option<i64> {
    match text {
        "a" | "an" | "one" => Some(1),
        "two" => Some(2),
        "three" => Some(3),
        "four" => Some(4),
        "five" => Some(5),
        "six" => Some(6),
        _ if !text.is_empty() && text.len() <= 4 && text.bytes().all(|b| b.is_ascii_digit()) => {
            text.parse().ok().filter(|value| *value > 0)
        }
        _ => None,
    }
}

/// The date `month`/`day`, in `year` or, without one, on or after `today`.
fn on_or_after(today: Date, month: i8, day: i8, year: Option<i16>) -> Option<Date> {
    if let Some(year) = year {
        return Date::new(year, month, day).ok();
    }
    let this = Date::new(today.year(), month, day).ok();
    match this {
        Some(date) if date >= today => Some(date),
        _ => Date::new(today.year() + 1, month, day).ok(),
    }
}

/// The first `weekday` strictly after `today`.
pub(crate) fn next_weekday(today: Date, weekday: Weekday) -> Date {
    let ahead = (weekday.to_monday_zero_offset() - today.weekday().to_monday_zero_offset() + 7) % 7;
    let ahead = if ahead == 0 { 7 } else { ahead };
    today.checked_add(i64::from(ahead).days()).unwrap_or(today)
}

fn add(today: Date, count: i64, unit: &str) -> Option<Date> {
    let span = match unit.trim_end_matches('s') {
        "day" => count.days(),
        "week" => count.weeks(),
        "month" => count.months(),
        "year" => count.years(),
        _ => return None,
    };
    today.checked_add(span).ok()
}

/// A numeric date: `2026-12-24`, `24/12`, `24/12/2026` (day first, or month first when that is
/// the only valid reading).
fn numeric(text: &str, today: Date) -> Option<Date> {
    if let [y, m, d] = text.split('-').collect::<Vec<_>>()[..] {
        if y.len() == 4 && m.len() == 2 && d.len() == 2 {
            return Date::new(y.parse().ok()?, m.parse().ok()?, d.parse().ok()?).ok();
        }
        return None;
    }
    let parts: Vec<&str> = text.split('/').collect();
    if !(2..=3).contains(&parts.len())
        || parts
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let first: i8 = parts[0].parse().ok()?;
    let second: i8 = parts[1].parse().ok()?;
    let year = match parts.get(2) {
        Some(text) if text.len() == 4 => Some(text.parse().ok()?),
        Some(text) if text.len() == 2 => Some(2000 + text.parse::<i16>().ok()?),
        Some(_) => return None,
        None => None,
    };
    let valid = |month: i8, day: i8| (1..=12).contains(&month) && (1..=31).contains(&day);
    if valid(second, first) {
        on_or_after(today, second, first, year)
    } else if valid(first, second) {
        on_or_after(today, first, second, year)
    } else {
        None
    }
}

/// A date phrase without a leading `on`.
fn bare_date(words: &[Word], today: Date, loose: bool) -> Option<(usize, Date)> {
    let first = word(words, 0);
    let second = word(words, 1);
    match first {
        "today" | "tod" => return Some((1, today)),
        "tomorrow" | "tmr" | "tmrw" => return Some((1, today.tomorrow().ok()?)),
        "weekend" => return Some((1, next_weekday(today.yesterday().ok()?, Weekday::Saturday))),
        _ => {}
    }
    if first == "next" || first == "this" {
        match second {
            "week" if first == "next" => {
                return Some((2, next_weekday(today, Weekday::Monday)));
            }
            "month" if first == "next" => {
                let next = today.first_of_month().checked_add(1.month()).ok()?;
                return Some((2, next));
            }
            "weekend" => {
                return Some((2, next_weekday(today.yesterday().ok()?, Weekday::Saturday)));
            }
            _ => {}
        }
        let day = weekday(second, true)?;
        let date = if first == "this" {
            next_weekday(today.yesterday().ok()?, day)
        } else {
            next_weekday(today, day)
        };
        return Some((2, date));
    }
    if first == "in" {
        let count = number(second)?;
        let date = add(today, count, word(words, 2))?;
        return Some((3, date));
    }
    if let Some(day) = weekday(first, loose) {
        return Some((1, next_weekday(today, day)));
    }
    if let Some(date) = numeric(first, today) {
        return Some((1, date));
    }
    // "dec 24", "december 24th 2027", "24 dec", "24th of december"
    if let (Some(month), Some(day)) = (month(first), day_number(second)) {
        let year_word = year(word(words, 2));
        let date = on_or_after(today, month, day, year_word)?;
        return Some((2 + usize::from(year_word.is_some()), date));
    }
    if let Some(day) = day_number(first) {
        let (skip, name) = if second == "of" {
            (1, word(words, 2))
        } else {
            (0, second)
        };
        if let Some(month) = month(name) {
            let year_word = year(word(words, 2 + skip));
            let date = on_or_after(today, month, day, year_word)?;
            return Some((2 + skip + usize::from(year_word.is_some()), date));
        }
    }
    None
}

/// A date phrase, with an optional leading `on`.
pub(crate) fn date(words: &[Word], today: Date) -> Option<(usize, Date)> {
    if word(words, 0) == "on" {
        let (count, date) = bare_date(&words[1..], today, true)?;
        return Some((count + 1, date));
    }
    bare_date(words, today, false)
}

/// `5pm`, `5:30pm`, `17:00`, `noon`: one word.
fn clock(text: &str) -> Option<Time> {
    match text {
        "noon" | "midday" => return Some(Time::constant(12, 0, 0, 0)),
        "midnight" => return Some(Time::midnight()),
        _ => {}
    }
    let (body, meridiem) = if let Some(body) = text.strip_suffix("am") {
        (body, Some(false))
    } else if let Some(body) = text.strip_suffix("pm") {
        (body, Some(true))
    } else {
        (text, None)
    };
    let (hour, minute) = match body.split_once(':') {
        Some((hour, minute)) => (hour, Some(minute)),
        None => (body, None),
    };
    if meridiem.is_none() && minute.is_none() {
        return None;
    }
    hm(hour, minute, meridiem)
}

fn hm(hour: &str, minute: Option<&str>, meridiem: Option<bool>) -> Option<Time> {
    let digits = |text: &str, most: usize| {
        !text.is_empty() && text.len() <= most && text.bytes().all(|b| b.is_ascii_digit())
    };
    if !digits(hour, 2) || minute.is_some_and(|minute| minute.len() != 2 || !digits(minute, 2)) {
        return None;
    }
    let mut hour: i8 = hour.parse().ok()?;
    let minute: i8 = minute.map_or(Some(0), |minute| minute.parse().ok())?;
    if let Some(pm) = meridiem {
        if !(1..=12).contains(&hour) {
            return None;
        }
        hour = match (pm, hour) {
            (false, 12) => 0,
            (true, 12) => 12,
            (true, hour) => hour + 12,
            (false, hour) => hour,
        };
    }
    Time::new(hour, minute, 0, 0).ok()
}

/// A time phrase: `5pm`, `5 pm`, `17:00`, `at 9`, `at 5:30pm`.
pub(crate) fn time(words: &[Word]) -> Option<(usize, Time)> {
    let at = usize::from(word(words, 0) == "at");
    let first = word(words, at);
    if let Some(time) = clock(first) {
        return Some((at + 1, time));
    }
    let next = word(words, at + 1);
    if next == "am" || next == "pm" {
        let (hour, minute) = match first.split_once(':') {
            Some((hour, minute)) => (hour, Some(minute)),
            None => (first, None),
        };
        if let Some(time) = hm(hour, minute, Some(next == "pm")) {
            return Some((at + 2, time));
        }
    }
    if at == 1 {
        // "at 9" reads as 09:00, "at 17" as 17:00.
        return hm(first, None, None).map(|time| (2, time));
    }
    None
}

/// An ordinal day of the month for "on the 1st", or `-1` for "last day".
fn month_day(words: &[Word]) -> Option<(usize, i8)> {
    let mut index = usize::from(word(words, 0) == "the");
    if word(words, index) == "last" {
        index += 1;
        if word(words, index) == "day" {
            return Some((index + 1, -1));
        }
        return None;
    }
    let text = word(words, index);
    let has_suffix = ["st", "nd", "rd", "th"]
        .iter()
        .any(|suffix| text.ends_with(suffix));
    if !has_suffix && index == 0 {
        return None;
    }
    day_number(text).map(|day| (index + 1, day))
}

/// Weekdays separated by commas, `and` or `&`: `mon, thu`, `monday and friday`, `mon,thu`.
fn weekday_list(words: &[Word]) -> Option<(usize, Vec<Weekday>)> {
    let mut days = Vec::new();
    let mut used = 0;
    let mut index = 0;
    while let Some(item) = words.get(index) {
        if !days.is_empty() && (item.core == "and" || item.core == "&") {
            index += 1;
            continue;
        }
        let parsed: Option<Vec<Weekday>> = item
            .core
            .split(',')
            .filter(|part| !part.is_empty())
            .map(|part| weekday(part, true))
            .collect();
        match parsed {
            Some(found) if !found.is_empty() => {
                for day in found {
                    if !days.contains(&day) {
                        days.push(day);
                    }
                }
                index += 1;
                used = index;
            }
            _ => break,
        }
    }
    (!days.is_empty()).then_some((used, days))
}

fn frequency(unit: &str) -> Option<Frequency> {
    Some(match unit.trim_end_matches('s') {
        "minute" | "min" => Frequency::Minutely,
        "hour" | "hr" => Frequency::Hourly,
        "day" => Frequency::Daily,
        "week" => Frequency::Weekly,
        "month" => Frequency::Monthly,
        "year" => Frequency::Yearly,
        _ => return None,
    })
}

/// A repeat phrase: the rule, whether it counts from completion (`every!`), and the time if it
/// ends with `at <time>`.
pub(crate) struct Repeat {
    pub rule: Rule,
    pub from_completion: bool,
    pub time: Option<Time>,
}

const WORKDAYS: [Weekday; 5] = [
    Weekday::Monday,
    Weekday::Tuesday,
    Weekday::Wednesday,
    Weekday::Thursday,
    Weekday::Friday,
];

fn every(days: &[Weekday]) -> Vec<ByDay> {
    days.iter().map(|day| ByDay::every(*day)).collect()
}

/// `every day`, `every 2 weeks`, `every other month`, `every weekday`, `every mon, thu`,
/// `every month on the 1st`, `every 15th`, `every! 4 weeks`, `daily`, `weekly`.
pub(crate) fn repeat(words: &[Word]) -> Option<(usize, Repeat)> {
    let first = words.first()?;
    let single = match first.core.as_str() {
        "daily" => Some(Frequency::Daily),
        "weekly" => Some(Frequency::Weekly),
        "monthly" => Some(Frequency::Monthly),
        "yearly" | "annually" => Some(Frequency::Yearly),
        "hourly" => Some(Frequency::Hourly),
        _ => None,
    };
    let (mut used, rule, from_completion) = if let Some(frequency) = single {
        (1, Rule::every(frequency, 1), false)
    } else {
        let from_completion = match first.raw.as_str() {
            "every!" => true,
            _ if first.core == "every" => false,
            _ => return None,
        };
        let (count, rule) = after_every(&words[1..])?;
        (count + 1, rule, from_completion)
    };
    let mut time = None;
    if word(words, used) == "at"
        && let Some((count, found)) = self::time(&words[used..])
    {
        used += count;
        time = Some(found);
    }
    Some((
        used,
        Repeat {
            rule,
            from_completion,
            time,
        },
    ))
}

fn after_every(words: &[Word]) -> Option<(usize, Rule)> {
    let first = word(words, 0);
    match first {
        "weekday" | "workday" | "weekdays" | "workdays" => {
            let mut rule = Rule::every(Frequency::Weekly, 1);
            rule.by_day = every(&WORKDAYS);
            return Some((1, rule));
        }
        "weekend" | "weekends" => {
            let mut rule = Rule::every(Frequency::Weekly, 1);
            rule.by_day = every(&[Weekday::Saturday, Weekday::Sunday]);
            return Some((1, rule));
        }
        _ => {}
    }
    if let Some((count, days)) = weekday_list(words) {
        let mut rule = Rule::every(Frequency::Weekly, 1);
        rule.by_day = every(&days);
        return Some((count, rule));
    }
    if let Some((count, day)) = month_day(words) {
        let mut rule = Rule::every(Frequency::Monthly, 1);
        rule.by_month_day = vec![day];
        return Some((count, rule));
    }
    let (skip, interval) = if first == "other" {
        (1, 2)
    } else if let Some(count) = number(first).filter(|_| first != "a" && first != "an") {
        (1, u32::try_from(count).ok()?)
    } else {
        (0, 1)
    };
    let frequency = frequency(word(words, skip))?;
    let mut rule = Rule::every(frequency, interval);
    let mut used = skip + 1;
    if word(words, used) == "on" {
        let rest = &words[used + 1..];
        match frequency {
            Frequency::Weekly => {
                if let Some((count, days)) = weekday_list(rest) {
                    rule.by_day = every(&days);
                    used += 1 + count;
                }
            }
            Frequency::Monthly => {
                if let Some((count, day)) = month_day(rest) {
                    rule.by_month_day = vec![day];
                    used += 1 + count;
                }
            }
            _ => {}
        }
    }
    Some((used, rule))
}
