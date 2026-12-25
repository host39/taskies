//! Splitting quick-add text into words, with character offsets, and matching known names.

/// Punctuation that may follow a word without being part of it.
const TRAILING: [char; 7] = [',', '.', ';', '!', '?', ':', ')'];

/// One whitespace-separated word. Offsets are character indexes into the text; `end` stops
/// before trailing punctuation.
#[derive(Clone, Debug)]
pub(crate) struct Word {
    pub start: usize,
    pub end: usize,
    /// Lowercase, without trailing punctuation.
    pub core: String,
    /// Lowercase, as typed.
    pub raw: String,
}

/// The text in lowercase, one character for each character of the input, so offsets match.
pub(crate) fn fold(text: &str) -> Vec<char> {
    text.chars()
        .map(|c| c.to_lowercase().next().unwrap_or(c))
        .collect()
}

pub(crate) fn split(lower: &[char]) -> Vec<Word> {
    let mut words = Vec::new();
    let mut index = 0;
    while index < lower.len() {
        if lower[index].is_whitespace() {
            index += 1;
            continue;
        }
        let start = index;
        while index < lower.len() && !lower[index].is_whitespace() {
            index += 1;
        }
        let mut end = index;
        while end > start + 1 && TRAILING.contains(&lower[end - 1]) {
            end -= 1;
        }
        words.push(Word {
            start,
            end,
            core: lower[start..end].iter().collect(),
            raw: lower[start..index].iter().collect(),
        });
    }
    words
}

/// Whether a name may end at `end`: at the end of the text, before whitespace, or before
/// trailing punctuation.
fn boundary(lower: &[char], end: usize) -> bool {
    match lower.get(end) {
        None => true,
        Some(c) => c.is_whitespace() || TRAILING.contains(c),
    }
}

/// All equally longest names that the text spells at `start`, in catalog order.
pub(crate) fn longest_matches<'a>(
    lower: &[char],
    start: usize,
    names: impl Iterator<Item = (&'a str, &'a str)>,
) -> Option<(Vec<&'a str>, usize)> {
    let mut ids = Vec::new();
    let mut longest = start;
    for (id, name) in names {
        let name = fold(name.trim());
        if name.is_empty() {
            continue;
        }
        let end = start + name.len();
        if end < longest
            || end > lower.len()
            || lower[start..end] != name[..]
            || !boundary(lower, end)
        {
            continue;
        }
        if end > longest {
            ids.clear();
            longest = end;
        }
        ids.push(id);
    }
    (!ids.is_empty()).then_some((ids, longest))
}

/// The first longest match, for tokens whose choice follows catalog order.
pub(crate) fn longest<'a>(
    lower: &[char],
    start: usize,
    names: impl Iterator<Item = (&'a str, &'a str)>,
) -> Option<(&'a str, usize)> {
    let (ids, end) = longest_matches(lower, start, names)?;
    Some((ids[0], end))
}
