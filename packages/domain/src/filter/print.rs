//! `Filter` to canonical text: lower case keywords, `&` and `|` with single spaces, `, `
//! between queries, and parentheses around every `&` or `|` group nested in another.

use crate::filter::ast::{DateRef, Filter};

/// Canonical text for a list of queries. `parse(print(filters))` gives `filters` back for any
/// list `parse` can produce.
pub fn print(filters: &[Filter]) -> String {
    let mut out = String::new();
    for (index, filter) in filters.iter().enumerate() {
        if index > 0 {
            out.push_str(", ");
        }
        write(filter, &mut out);
    }
    out
}

fn is_group(filter: &Filter) -> bool {
    matches!(filter, Filter::And { .. } | Filter::Or { .. })
}

fn nested(filter: &Filter, out: &mut String) {
    if is_group(filter) {
        out.push('(');
        write(filter, out);
        out.push(')');
    } else {
        write(filter, out);
    }
}

fn join(filters: &[Filter], operator: &str, empty: &str, out: &mut String) {
    if filters.is_empty() {
        out.push_str(empty);
    }
    for (index, filter) in filters.iter().enumerate() {
        if index > 0 {
            out.push_str(operator);
        }
        nested(filter, out);
    }
}

/// Escapes the characters that would end a name or search text, and a leading `#` that would
/// turn `#` into `##`.
fn text(value: &str, out: &mut String) {
    for (index, c) in value.chars().enumerate() {
        if matches!(c, '&' | '|' | '(' | ')' | ',' | '\\') || (index == 0 && c == '#') {
            out.push('\\');
        }
        out.push(c);
    }
}

fn date(keyword: &str, value: DateRef, out: &mut String) {
    out.push_str(keyword);
    out.push_str(": ");
    match value {
        DateRef::Date { date } => out.push_str(&date.to_string()),
        DateRef::Relative { days: 0 } => out.push_str("today"),
        DateRef::Relative { days: 1 } => out.push_str("tomorrow"),
        DateRef::Relative { days: -1 } => out.push_str("yesterday"),
        DateRef::Relative { days } if days < 0 => {
            out.push_str(&format!("-{} days", days.unsigned_abs()));
        }
        DateRef::Relative { days } => out.push_str(&format!("+{days} days")),
    }
}

/// Minutes as the parser reads them back: `45m`, `2h`, `1h 30m`.
fn minutes(keyword: &str, value: u32, out: &mut String) {
    out.push_str(keyword);
    out.push_str(": ");
    match (value / 60, value % 60) {
        (0, minutes) => out.push_str(&format!("{minutes}m")),
        (hours, 0) => out.push_str(&format!("{hours}h")),
        (hours, minutes) => out.push_str(&format!("{hours}h {minutes}m")),
    }
}

fn write(filter: &Filter, out: &mut String) {
    let word = match filter {
        Filter::And { filters } => return join(filters, " & ", "all", out),
        Filter::Or { filters } => return join(filters, " | ", "!all", out),
        Filter::Not { filter } => {
            out.push('!');
            return nested(filter, out);
        }
        Filter::NextDays { days } => return out.push_str(&format!("next {days} days")),
        Filter::Due { date: value } => return date("due", *value, out),
        Filter::DueBefore { date: value } => return date("due before", *value, out),
        Filter::DueAfter { date: value } => return date("due after", *value, out),
        Filter::CreatedBefore { date: value } => return date("created before", *value, out),
        Filter::CreatedAfter { date: value } => return date("created after", *value, out),
        Filter::ModifiedBefore { date: value } => return date("modified before", *value, out),
        Filter::ModifiedAfter { date: value } => return date("modified after", *value, out),
        Filter::SpentOver { minutes: value } => return minutes("spent over", *value, out),
        Filter::SpentUnder { minutes: value } => return minutes("spent under", *value, out),
        Filter::EstimateOver { minutes: value } => return minutes("estimate over", *value, out),
        Filter::EstimateUnder { minutes: value } => {
            return minutes("estimate under", *value, out);
        }
        Filter::Priority { level } => return out.push_str(&format!("p{level}")),
        Filter::Project { name, subprojects } => {
            out.push_str(if *subprojects { "##" } else { "#" });
            return text(name, out);
        }
        Filter::Section { name } => {
            out.push('/');
            return text(name, out);
        }
        Filter::Label { name } => {
            out.push('@');
            return text(name, out);
        }
        Filter::Search { text: value } => {
            out.push_str("search: ");
            return text(value, out);
        }
        Filter::All => "all",
        Filter::Today => "today",
        Filter::Tomorrow => "tomorrow",
        Filter::Yesterday => "yesterday",
        Filter::Overdue => "overdue",
        Filter::NoDate => "no date",
        Filter::HasDate => "has date",
        Filter::ThisWeek => "this week",
        Filter::NextWeek => "next week",
        Filter::ThisMonth => "this month",
        Filter::NoLabels => "no labels",
        Filter::HasLabels => "has labels",
        Filter::Subtask => "subtask",
        Filter::Parent => "parent",
        Filter::HasNotes => "has notes",
        Filter::Completed => "completed",
        Filter::Open => "open",
        Filter::Recurring => "recurring",
        Filter::HasEstimate => "has estimate",
        Filter::NoEstimate => "no estimate",
        Filter::OverEstimate => "over estimate",
    };
    out.push_str(word);
}
