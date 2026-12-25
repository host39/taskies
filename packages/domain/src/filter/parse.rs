//! Text to `Filter`: a hand-written recursive descent parser with character offsets in errors.

use jiff::civil::Date;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::filter::ast::{DateRef, Filter};
use crate::time::parse_duration;

/// The most days `next N days`, `N days` and `+N days` may name (about 27 years).
pub const MAX_DAYS: u32 = 10_000;

/// Longest filter query, in Unicode characters.
pub const MAX_QUERY: usize = 2_000;

/// Combined limit for nested groups and negations.
const MAX_DEPTH: usize = 32;

/// A syntax error. `start` and `end` are character offsets (Unicode scalar values) into the
/// query, `end` exclusive; the span is empty when the query ended too early.
#[derive(Clone, Debug, Deserialize, Eq, Error, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
#[error("{message}")]
pub struct FilterError {
    pub message: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub start: usize,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub end: usize,
}

impl FilterError {
    fn new(message: impl Into<String>, start: usize, end: usize) -> Self {
        Self {
            message: message.into(),
            start,
            end,
        }
    }
}

/// Parses a query. A `,` separates independent queries, so the result holds one filter per
/// query; a blank query gives an empty list.
pub fn parse(query: &str) -> Result<Vec<Filter>, FilterError> {
    let chars: Vec<_> = query.chars().take(MAX_QUERY + 1).collect();
    if chars.len() > MAX_QUERY {
        return Err(FilterError::new(
            format!("The query must be at most {MAX_QUERY} characters"),
            MAX_QUERY,
            MAX_QUERY + 1,
        ));
    }
    let mut parser = Parser { chars, pos: 0 };
    let mut filters = Vec::new();
    parser.skip_space();
    if parser.peek().is_none() {
        return Ok(filters);
    }
    loop {
        filters.push(parser.or(0)?);
        parser.skip_space();
        match parser.peek() {
            None => return Ok(filters),
            Some(',') => parser.pos += 1,
            Some(')') => {
                return Err(FilterError::new(
                    "This ) has no matching (",
                    parser.pos,
                    parser.pos + 1,
                ));
            }
            Some(_) => return Err(parser.expected_operator()),
        }
    }
}

/// A character of the query and its offset; escaped characters keep the offset of their `\`.
type Spanned = (char, usize);

struct Parser {
    chars: Vec<char>,
    pos: usize,
}

fn is_stop(c: char) -> bool {
    matches!(c, '&' | '|' | '(' | ')' | ',')
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }

    fn skip_space(&mut self) {
        while self.peek().is_some_and(char::is_whitespace) {
            self.pos += 1;
        }
    }

    fn expected_operator(&self) -> FilterError {
        let label = self.peek().map(String::from).unwrap_or_default();
        FilterError::new(
            format!("Expected &, | or , before {label}"),
            self.pos,
            self.pos + 1,
        )
    }

    fn or(&mut self, depth: usize) -> Result<Filter, FilterError> {
        let mut filters = vec![self.and(depth)?];
        loop {
            self.skip_space();
            if self.peek() != Some('|') {
                break;
            }
            self.pos += 1;
            filters.push(self.and(depth)?);
        }
        Ok(if filters.len() == 1 {
            filters.remove(0)
        } else {
            Filter::Or { filters }
        })
    }

    fn and(&mut self, depth: usize) -> Result<Filter, FilterError> {
        let mut filters = vec![self.unary(depth)?];
        loop {
            self.skip_space();
            if self.peek() != Some('&') {
                break;
            }
            self.pos += 1;
            filters.push(self.unary(depth)?);
        }
        Ok(if filters.len() == 1 {
            filters.remove(0)
        } else {
            Filter::And { filters }
        })
    }

    fn unary(&mut self, depth: usize) -> Result<Filter, FilterError> {
        self.skip_space();
        if matches!(self.peek(), Some('!' | '(')) && depth == MAX_DEPTH {
            return Err(FilterError::new(
                format!("Use at most {MAX_DEPTH} nested groups and negations"),
                self.pos,
                self.pos + 1,
            ));
        }
        if self.peek() == Some('!') {
            self.pos += 1;
            let filter = self.unary(depth + 1)?;
            return Ok(Filter::Not {
                filter: Box::new(filter),
            });
        }
        self.primary(depth)
    }

    fn primary(&mut self, depth: usize) -> Result<Filter, FilterError> {
        self.skip_space();
        let start = self.pos;
        match self.peek() {
            None => Err(FilterError::new("Expected a filter", start, start)),
            Some('(') => {
                self.pos += 1;
                let inner = self.or(depth + 1)?;
                self.skip_space();
                match self.peek() {
                    Some(')') => {
                        self.pos += 1;
                        Ok(inner)
                    }
                    None => Err(FilterError::new("This ( is never closed", start, start + 1)),
                    Some(',') => Err(FilterError::new(
                        "Expected ) before ,",
                        self.pos,
                        self.pos + 1,
                    )),
                    Some(_) => Err(self.expected_operator()),
                }
            }
            Some(c) if is_stop(c) => Err(FilterError::new(
                format!("Expected a filter before {c}"),
                start,
                start + 1,
            )),
            Some('#') => {
                self.pos += 1;
                let subprojects = self.peek() == Some('#');
                if subprojects {
                    self.pos += 1;
                }
                let sigil = if subprojects { "##" } else { "#" };
                let name = self.name(start, sigil, "project")?;
                Ok(Filter::Project { name, subprojects })
            }
            Some('/') => {
                self.pos += 1;
                let name = self.name(start, "/", "section")?;
                Ok(Filter::Section { name })
            }
            Some('@') => {
                self.pos += 1;
                let name = self.name(start, "@", "label")?;
                Ok(Filter::Label { name })
            }
            Some(_) => {
                let text = self.text();
                keyword(&text)
            }
        }
    }

    /// Reads up to the next operator, parenthesis or comma; `\` takes the next character as
    /// it is. Surrounding whitespace is dropped.
    fn text(&mut self) -> Vec<Spanned> {
        let mut text = Vec::new();
        while let Some(c) = self.peek() {
            if is_stop(c) {
                break;
            }
            let at = self.pos;
            self.pos += 1;
            if c == '\\'
                && let Some(next) = self.peek()
            {
                self.pos += 1;
                text.push((next, at));
                continue;
            }
            text.push((c, at));
        }
        trim(&text).to_vec()
    }

    fn name(&mut self, start: usize, sigil: &str, what: &str) -> Result<String, FilterError> {
        let text = self.text();
        if text.is_empty() {
            return Err(FilterError::new(
                format!("Expected a {what} name after {sigil}"),
                start,
                self.pos,
            ));
        }
        Ok(text.iter().map(|(c, _)| c).collect())
    }
}

fn trim(text: &[Spanned]) -> &[Spanned] {
    let start = text
        .iter()
        .position(|(c, _)| !c.is_whitespace())
        .unwrap_or(text.len());
    let end = text
        .iter()
        .rposition(|(c, _)| !c.is_whitespace())
        .map_or(start, |index| index + 1);
    &text[start..end]
}

fn plain(text: &[Spanned]) -> String {
    text.iter().map(|(c, _)| c).collect()
}

/// Lower case words joined by single spaces.
fn normalize(text: &[Spanned]) -> String {
    plain(text)
        .split_whitespace()
        .map(str::to_lowercase)
        .collect::<Vec<_>>()
        .join(" ")
}

/// Offsets covering `text`, which must not be empty.
fn span(text: &[Spanned]) -> (usize, usize) {
    let start = text.first().map_or(0, |(_, at)| *at);
    let end = text.last().map_or(start, |(_, at)| *at + 1);
    (start, end)
}

fn keyword(text: &[Spanned]) -> Result<Filter, FilterError> {
    let (start, end) = span(text);
    if let Some(colon) = text.iter().position(|(c, _)| *c == ':') {
        let head = normalize(&text[..colon]);
        let head_end = text[colon].1 + 1;
        let tail = trim(&text[colon + 1..]);
        let date = |make: fn(DateRef) -> Filter| date_ref(tail, &head, start, head_end).map(make);
        let minutes = |make: fn(u32) -> Filter| duration(tail, &head, start, head_end).map(make);
        return match head.as_str() {
            "due" => date(|date| Filter::Due { date }),
            "due before" => date(|date| Filter::DueBefore { date }),
            "due after" => date(|date| Filter::DueAfter { date }),
            "created before" => date(|date| Filter::CreatedBefore { date }),
            "created after" => date(|date| Filter::CreatedAfter { date }),
            "modified before" => date(|date| Filter::ModifiedBefore { date }),
            "modified after" => date(|date| Filter::ModifiedAfter { date }),
            "spent over" => minutes(|minutes| Filter::SpentOver { minutes }),
            "spent under" => minutes(|minutes| Filter::SpentUnder { minutes }),
            "estimate over" => minutes(|minutes| Filter::EstimateOver { minutes }),
            "estimate under" => minutes(|minutes| Filter::EstimateUnder { minutes }),
            "search" if tail.is_empty() => Err(FilterError::new(
                "Expected words after search:",
                start,
                head_end,
            )),
            "search" => Ok(Filter::Search { text: plain(tail) }),
            _ => Err(FilterError::new(
                format!("Unknown filter {}:", plain(trim(&text[..colon]))),
                start,
                head_end,
            )),
        };
    }
    let phrase = normalize(text);
    let filter = match phrase.as_str() {
        "all" => Filter::All,
        "today" => Filter::Today,
        "tomorrow" => Filter::Tomorrow,
        "yesterday" => Filter::Yesterday,
        "overdue" => Filter::Overdue,
        "no date" => Filter::NoDate,
        "has date" => Filter::HasDate,
        "this week" => Filter::ThisWeek,
        "next week" => Filter::NextWeek,
        "this month" => Filter::ThisMonth,
        "no priority" => Filter::Priority { level: 4 },
        "no labels" => Filter::NoLabels,
        "has labels" => Filter::HasLabels,
        "subtask" => Filter::Subtask,
        "parent" => Filter::Parent,
        "has notes" => Filter::HasNotes,
        "completed" => Filter::Completed,
        "open" => Filter::Open,
        "recurring" => Filter::Recurring,
        "has estimate" => Filter::HasEstimate,
        "no estimate" => Filter::NoEstimate,
        "over estimate" => Filter::OverEstimate,
        _ => return wordy(&phrase, text, start, end),
    };
    Ok(filter)
}

/// Priorities and day counts: `p1`, `next 3 days`, `3 days`.
fn wordy(phrase: &str, text: &[Spanned], start: usize, end: usize) -> Result<Filter, FilterError> {
    if let Some(digits) = phrase.strip_prefix('p')
        && !digits.is_empty()
        && digits.chars().all(|c| c.is_ascii_digit())
    {
        return match digits {
            "1" | "2" | "3" | "4" => Ok(Filter::Priority {
                level: digits.parse().unwrap_or(4),
            }),
            _ => Err(FilterError::new(
                "Priority must be p1, p2, p3 or p4",
                start,
                end,
            )),
        };
    }
    let words: Vec<&str> = phrase.split(' ').collect();
    let count = match words.as_slice() {
        ["next", count, "day" | "days"] | [count, "day" | "days"] => Some(*count),
        _ => None,
    };
    if let Some(count) = count {
        return match count.parse::<u32>() {
            Ok(days) if days <= MAX_DAYS => Ok(Filter::NextDays { days }),
            _ => Err(FilterError::new(
                format!("Expected a number of days from 0 to {MAX_DAYS}"),
                start,
                end,
            )),
        };
    }
    Err(FilterError::new(
        format!("Unknown filter \"{}\"", plain(text)),
        start,
        end,
    ))
}

fn duration(
    tail: &[Spanned],
    keyword: &str,
    start: usize,
    head_end: usize,
) -> Result<u32, FilterError> {
    if tail.is_empty() {
        return Err(FilterError::new(
            format!("Expected a duration after {keyword}:"),
            start,
            head_end,
        ));
    }
    let (tail_start, tail_end) = span(tail);
    parse_duration(&plain(tail)).map_err(|_| {
        FilterError::new(
            format!("Expected a duration like 30m or 1h 30m after {keyword}:"),
            tail_start,
            tail_end,
        )
    })
}

fn date_ref(
    tail: &[Spanned],
    keyword: &str,
    start: usize,
    head_end: usize,
) -> Result<DateRef, FilterError> {
    let expected = || format!("Expected a date after {keyword}:");
    if tail.is_empty() {
        return Err(FilterError::new(expected(), start, head_end));
    }
    let (tail_start, tail_end) = span(tail);
    let text = normalize(tail);
    match text.as_str() {
        "today" => return Ok(DateRef::Relative { days: 0 }),
        "tomorrow" => return Ok(DateRef::Relative { days: 1 }),
        "yesterday" => return Ok(DateRef::Relative { days: -1 }),
        _ => {}
    }
    if let Some((count, "day" | "days")) = text.split_once(' ')
        && let Some((sign, digits)) = count.split_at_checked(1)
        && matches!(sign, "+" | "-")
    {
        return match digits.parse::<u32>() {
            Ok(days) if days <= MAX_DAYS => {
                // MAX_DAYS fits in i32.
                let days = i32::try_from(days).unwrap_or(i32::MAX);
                Ok(DateRef::Relative {
                    days: if sign == "-" { -days } else { days },
                })
            }
            _ => Err(FilterError::new(
                format!("Expected a number of days from 0 to {MAX_DAYS}"),
                tail_start,
                tail_end,
            )),
        };
    }
    match iso_date(&text) {
        Some(Ok(date)) => Ok(DateRef::Date { date }),
        Some(Err(())) => Err(FilterError::new(
            format!("{text} is not a valid date"),
            tail_start,
            tail_end,
        )),
        None => Err(FilterError::new(expected(), tail_start, tail_end)),
    }
}

/// `YYYY-MM-DD`: `None` when the text has another shape, `Some(Err)` when it names no day
/// (`2027-02-29`).
fn iso_date(text: &str) -> Option<Result<Date, ()>> {
    let bytes = text.as_bytes();
    let shaped = bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit());
    if !shaped {
        return None;
    }
    let year: i16 = text.get(..4)?.parse().ok()?;
    let month: i8 = text.get(5..7)?.parse().ok()?;
    let day: i8 = text.get(8..10)?.parse().ok()?;
    Some(Date::new(year, month, day).map_err(|_| ()))
}
