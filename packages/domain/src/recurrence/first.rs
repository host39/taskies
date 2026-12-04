//! The first date of a new series: where a recurring task without a due date starts.

use jiff::civil::Date;

use crate::recurrence::{ByDay, Frequency, Rule};

/// Most days `first` looks ahead.
const LOOKAHEAD: usize = 400;

fn nth_fits(day: ByDay, date: Date) -> bool {
    if date.weekday() != day.weekday {
        return false;
    }
    let index = i16::from(date.day());
    let length = i16::from(date.days_in_month());
    match day.nth {
        0 => true,
        nth if nth > 0 => (index - 1) / 7 + 1 == i16::from(nth),
        nth => (length - index) / 7 + 1 == -i16::from(nth),
    }
}

/// Whether `date` is one of the days the rule picks (its `BYDAY` and `BYMONTHDAY` parts).
fn fits(rule: &Rule, date: Date) -> bool {
    match rule.frequency {
        Frequency::Weekly if !rule.by_day.is_empty() => {
            rule.by_day.iter().any(|day| day.weekday == date.weekday())
        }
        Frequency::Monthly if !rule.by_month_day.is_empty() => {
            let length = i16::from(date.days_in_month());
            rule.by_month_day.iter().any(|day| {
                let day = i16::from(*day);
                let wanted = if day < 0 { length + day + 1 } else { day };
                wanted == i16::from(date.day())
            })
        }
        Frequency::Monthly if !rule.by_day.is_empty() => {
            rule.by_day.iter().any(|day| nth_fits(*day, date))
        }
        _ => true,
    }
}

/// The first day on or after `from` that the rule picks: `from` itself for a rule without
/// weekdays or month days ("every 2 weeks" starts today), else the next matching day ("every
/// month on the 1st" started on 4 December starts on 1 January).
pub fn first(rule: &Rule, from: Date) -> Date {
    let mut day = from;
    for _ in 0..LOOKAHEAD {
        if fits(rule, day) {
            return day;
        }
        match day.tomorrow() {
            Ok(next) => day = next,
            Err(_) => break,
        }
    }
    from
}
