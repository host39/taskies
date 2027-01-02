//! Quick-add syntax (English): reads a task's fields from its title.
//!
//! `Pay rent every month on the 1st #Home @bills p1` becomes the title `Pay rent` in project
//! Home with the label `bills`, priority 1, repeating monthly on the 1st. Every recognised token
//! comes back with its character range so an editor can highlight it, and ranges listed in
//! `ignore` stay plain text (the user clicked the highlight to keep it). See `docs/defaults.md`.

mod phrases;
mod words;

#[cfg(test)]
mod tests;

use jiff::civil::{Date, Time};
use serde::{Deserialize, Serialize};

use crate::defaults::{Catalog, Typed};
use crate::model::{Due, Recurrence};
use crate::quickadd::words::{Word, fold, longest, longest_matches, split};

/// What a token is.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "TokenKind"))]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Project,
    Section,
    Label,
    Priority,
    Date,
    Time,
    Recurrence,
    Start,
}

/// A recognised part of the text: `start..end` in characters (the WebAssembly binding converts
/// to UTF-16 string indexes).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Token {
    pub kind: Kind,
    pub start: usize,
    pub end: usize,
}

/// A range of the text to keep as plain text.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Span {
    pub start: usize,
    pub end: usize,
}

/// The parse: the fields read from the text (the cleaned title included), the names of labels
/// that do not exist yet (the caller creates them), and the tokens in text order.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct QuickAdd {
    pub fields: Typed,
    pub new_labels: Vec<String>,
    pub tokens: Vec<Token>,
    /// Lists that still match after preferring owned ones. An unresolved token stays in the title.
    pub project_choices: Vec<String>,
}

/// The user's clock and what to leave alone.
#[derive(Clone, Debug)]
pub struct Options<'a> {
    pub today: Date,
    pub now: Time,
    /// The project of the view, for `/Section` without `#Project`.
    pub project_id: Option<&'a str>,
    pub ignore: &'a [Span],
    /// Lists owned by somebody else, from the caller's sharing metadata.
    pub joined_projects: &'a [String],
}

struct Parser<'a> {
    lower: Vec<char>,
    words: Vec<Word>,
    catalog: Catalog<'a>,
    options: &'a Options<'a>,
    tokens: Vec<Token>,
    found: QuickAdd,
    unresolved_project: Option<Span>,
    date: Option<Date>,
    time: Option<Time>,
    rule: Option<(crate::recurrence::Rule, bool)>,
}

impl Parser<'_> {
    fn ignored(&self, start: usize, end: usize) -> bool {
        self.options
            .ignore
            .iter()
            .any(|span| span.start < end && start < span.end)
    }

    /// Index of the first word that starts at or after `offset`.
    fn word_after(&self, offset: usize) -> usize {
        self.words
            .iter()
            .position(|word| word.start >= offset)
            .unwrap_or(self.words.len())
    }

    /// Records a token over words `from..to` (exclusive); false if it touches an ignored range.
    fn take(&mut self, kind: Kind, from: usize, to: usize) -> bool {
        let start = self.words[from].start;
        let end = self.words[to - 1].end;
        if self.ignored(start, end) {
            return false;
        }
        self.tokens.push(Token { kind, start, end });
        true
    }

    /// `#Project`: the longest known name, preferring owned lists at the same length.
    fn project(&mut self, index: usize) -> Option<usize> {
        let word = &self.words[index];
        if !word.core.starts_with('#')
            || self.found.fields.project_id.is_some()
            || !self.found.project_choices.is_empty()
        {
            return None;
        }
        let names = self
            .catalog
            .projects
            .iter()
            .map(|project| (project.id.as_str(), project.name.as_str()));
        let (mut ids, end) = longest_matches(&self.lower, word.start + 1, names)?;
        let next = self.word_after(end);
        if self.ignored(word.start, self.words[next - 1].end) {
            return None;
        }
        if ids.iter().any(|id| !self.joined(id)) {
            ids.retain(|id| !self.joined(id));
        }
        let chosen = self
            .options
            .project_id
            .filter(|id| ids.len() > 1 && ids.contains(id))
            .or_else(|| (ids.len() == 1).then_some(ids[0]));
        if let Some(id) = chosen.map(str::to_owned) {
            self.take(Kind::Project, index, next);
            self.found.fields.project_id = Some(id);
        } else {
            self.found.project_choices = ids.into_iter().map(str::to_owned).collect();
            self.unresolved_project = Some(Span {
                start: word.start,
                end,
            });
        }
        Some(next)
    }

    fn joined(&self, id: &str) -> bool {
        self.options
            .joined_projects
            .iter()
            .any(|joined| joined == id)
    }

    /// `/Section`, in the named list, the open list, or an owned list.
    fn section(&mut self, index: usize) -> Option<usize> {
        let word = &self.words[index];
        if !word.core.starts_with('/')
            || self.found.fields.section_id.is_some()
            || !self.found.project_choices.is_empty()
        {
            return None;
        }
        let project = self
            .found
            .fields
            .project_id
            .as_deref()
            .or(self.options.project_id);
        let matching = self.catalog.sections.iter().filter(|section| {
            project.map_or_else(
                || !self.joined(&section.project_id),
                |id| section.project_id == id,
            )
        });
        let (ids, end) = longest_matches(
            &self.lower,
            word.start + 1,
            matching
                .clone()
                .map(|section| (section.id.as_str(), section.name.as_str())),
        )?;
        let next = self.word_after(end);
        if self.ignored(word.start, self.words[next - 1].end) {
            return None;
        }
        let mut sections = matching.filter(|section| ids.contains(&section.id.as_str()));
        let first = sections.next()?;
        let mut projects = vec![first.project_id.as_str()];
        for section in sections {
            let id = section.project_id.as_str();
            if !projects.contains(&id) {
                projects.push(id);
            }
        }
        if projects.len() > 1 {
            self.found.project_choices = projects.into_iter().map(str::to_owned).collect();
            return Some(next);
        }
        let section = first.id.clone();
        let fallback = project.is_none().then(|| first.project_id.clone());
        self.take(Kind::Section, index, next);
        if let Some(id) = fallback {
            self.found.fields.project_id = Some(id);
        }
        self.found.fields.section_id = Some(section);
        Some(next)
    }

    /// `@label`: the longest known label name, else a new label named by the word.
    fn label(&mut self, index: usize, text: &[char]) -> Option<usize> {
        let word = &self.words[index];
        if !word.core.starts_with('@') || word.core.chars().count() < 2 {
            return None;
        }
        let names = self
            .catalog
            .labels
            .iter()
            .map(|label| (label.id.as_str(), label.name.as_str()));
        if let Some((id, end)) = longest(&self.lower, word.start + 1, names) {
            let id = id.to_owned();
            let next = self.word_after(end);
            if !self.take(Kind::Label, index, next) {
                return None;
            }
            let labels = self.found.fields.labels.get_or_insert_with(Vec::new);
            if !labels.contains(&id) {
                labels.push(id);
            }
            return Some(next);
        }
        let name: String = text[word.start + 1..word.end].iter().collect();
        if !self.take(Kind::Label, index, index + 1) {
            return None;
        }
        let folded = name.to_lowercase();
        if !self
            .found
            .new_labels
            .iter()
            .any(|other| other.to_lowercase() == folded)
        {
            self.found.new_labels.push(name);
        }
        Some(index + 1)
    }

    fn priority(&mut self, index: usize) -> Option<usize> {
        if self.found.fields.priority.is_some() {
            return None;
        }
        let value = match self.words[index].core.as_str() {
            "p1" => 1,
            "p2" => 2,
            "p3" => 3,
            "p4" => 4,
            _ => return None,
        };
        self.take(Kind::Priority, index, index + 1).then(|| {
            self.found.fields.priority = Some(value);
            index + 1
        })
    }

    fn repeat(&mut self, index: usize) -> Option<usize> {
        if self.rule.is_some() {
            return None;
        }
        let (count, repeat) = phrases::repeat(&self.words[index..])?;
        if !self.take(Kind::Recurrence, index, index + count) {
            return None;
        }
        if self.time.is_none() {
            self.time = repeat.time;
        }
        self.rule = Some((repeat.rule, repeat.from_completion));
        Some(index + count)
    }

    /// `start <date> [time]`.
    fn start(&mut self, index: usize) -> Option<usize> {
        if self.words[index].core != "start" || self.found.fields.start.is_some() {
            return None;
        }
        let rest = &self.words[index + 1..];
        let (count, date) = phrases::date(rest, self.options.today).or_else(|| {
            let first = rest.first()?;
            let day = phrases::weekday(&first.core, true)?;
            Some((1, phrases::next_weekday(self.options.today, day)))
        })?;
        let mut used = 1 + count;
        let time = phrases::time(&self.words[index + used..]).map(|(count, time)| {
            used += count;
            time
        });
        self.take(Kind::Start, index, index + used).then(|| {
            self.found.fields.start = Some(Some(Due { date, time }));
            index + used
        })
    }

    fn date(&mut self, index: usize) -> Option<usize> {
        if self.date.is_some() {
            return None;
        }
        let (count, date) = phrases::date(&self.words[index..], self.options.today)?;
        self.take(Kind::Date, index, index + count).then(|| {
            self.date = Some(date);
            index + count
        })
    }

    fn time(&mut self, index: usize) -> Option<usize> {
        if self.time.is_some() {
            return None;
        }
        let (count, time) = phrases::time(&self.words[index..])?;
        self.take(Kind::Time, index, index + count).then(|| {
            self.time = Some(time);
            index + count
        })
    }
}

fn clean(text: &[char], tokens: &[Token]) -> String {
    let mut title = String::new();
    let mut start = 0;
    for token in tokens {
        append_title(&mut title, &text[start..token.start], start > 0);
        start = token.end;
    }
    let rest = &text[start..];
    if start > 0
        && rest
            .iter()
            .all(|c| c.is_whitespace() || matches!(c, ',' | ';'))
    {
        return title
            .trim_end()
            .trim_end_matches([',', ';'])
            .trim()
            .to_owned();
    }
    append_title(&mut title, rest, start > 0);
    title.trim().to_owned()
}

fn append_title(title: &mut String, text: &[char], after_token: bool) {
    let segment: String = text.iter().collect();
    if !after_token {
        title.push_str(&segment);
        return;
    }
    let content = segment.trim_start();
    if content.is_empty() {
        return;
    }
    title.truncate(title.trim_end().len());
    if segment.starts_with([',', ';', '.']) {
        while title.ends_with([',', ';']) {
            title.pop();
        }
        if !title.is_empty() {
            title.push_str(content);
        } else {
            title.push_str(content.trim_start_matches([',', ';', '.']).trim_start());
        }
    } else {
        if !title.is_empty() {
            title.push(' ');
        }
        title.push_str(content);
    }
}

/// Parses quick-add text. Known projects, sections and labels come from `catalog`; dates count
/// from `options.today`. A time without a date is today, or tomorrow once that time has passed;
/// a repeat without a date starts on its first matching day from today.
pub fn parse(text: &str, catalog: Catalog<'_>, options: &Options<'_>) -> QuickAdd {
    let chars: Vec<char> = text.chars().collect();
    let lower = fold(text);
    let words = split(&lower);
    let mut parser = Parser {
        lower,
        words,
        catalog,
        options,
        tokens: Vec::new(),
        found: QuickAdd::default(),
        unresolved_project: None,
        date: None,
        time: None,
        rule: None,
    };
    // The project first, so `/Section` before `#Project` still finds its section.
    let mut index = 0;
    while index < parser.words.len() {
        index = parser.project(index).unwrap_or(index + 1);
    }
    let mut index = 0;
    while index < parser.words.len() {
        let start = parser.words[index].start;
        if let Some(span) = parser.unresolved_project.filter(|span| span.start == start) {
            index = parser.word_after(span.end);
            continue;
        }
        let project = parser
            .tokens
            .iter()
            .find(|token| token.kind == Kind::Project && token.start == start)
            .copied();
        if let Some(token) = project {
            index = parser.word_after(token.end);
            continue;
        }
        index = parser
            .section(index)
            .or_else(|| parser.label(index, &chars))
            .or_else(|| parser.priority(index))
            .or_else(|| parser.repeat(index))
            .or_else(|| parser.start(index))
            .or_else(|| parser.date(index))
            .or_else(|| parser.time(index))
            .unwrap_or(index + 1);
    }

    let today = options.today;
    let date = match (parser.date, &parser.rule, parser.time) {
        (Some(date), _, _) => Some(date),
        (None, Some((rule, _)), _) => Some(crate::recurrence::first(rule, today)),
        (None, None, Some(time)) if time <= options.now => today.tomorrow().ok(),
        (None, None, Some(_)) => Some(today),
        (None, None, None) => None,
    };
    if let Some(date) = date {
        parser.found.fields.due = Some(Some(Due {
            date,
            time: parser.time,
        }));
    }
    if let Some((rule, from_completion)) = parser.rule.take() {
        parser.found.fields.recurrence = Some(Some(Recurrence {
            rule: rule.to_string(),
            from_completion,
        }));
    }
    parser.tokens.sort_by_key(|token| token.start);
    let mut found = parser.found;
    found.fields.title = Some(clean(&chars, &parser.tokens));
    found.tokens = parser.tokens;
    found
}
