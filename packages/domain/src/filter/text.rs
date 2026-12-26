//! Text matching shared by `search:` and `search`: case-insensitive, and blind to the accents
//! of the Latin alphabets (`é` matches `e`, `ß` matches `ss`).

use crate::filter::context::Context;
use crate::model::Task;

/// The letter without its accent, for lower case Latin-1 and Latin Extended-A letters.
fn base(c: char) -> Option<&'static str> {
    let plain = match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => "a",
        'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' => "c",
        'ď' | 'đ' | 'ð' => "d",
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' => "e",
        'ĝ' | 'ğ' | 'ġ' | 'ģ' => "g",
        'ĥ' | 'ħ' => "h",
        'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ı' => "i",
        'ĵ' => "j",
        'ķ' => "k",
        'ĺ' | 'ļ' | 'ľ' | 'ŀ' | 'ł' => "l",
        'ñ' | 'ń' | 'ņ' | 'ň' => "n",
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ŏ' | 'ő' => "o",
        'ŕ' | 'ŗ' | 'ř' => "r",
        'ś' | 'ŝ' | 'ş' | 'š' => "s",
        'ţ' | 'ť' | 'ŧ' => "t",
        'ù' | 'ú' | 'û' | 'ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' => "u",
        'ŵ' => "w",
        'ý' | 'ÿ' | 'ŷ' => "y",
        'ź' | 'ż' | 'ž' => "z",
        'ß' => "ss",
        'æ' => "ae",
        'œ' => "oe",
        'þ' => "th",
        _ => return None,
    };
    Some(plain)
}

/// Lower case without accents. Combining accents (U+0300 to U+036F) are dropped too, so
/// decomposed text folds like composed text.
pub fn fold(value: &str) -> String {
    if value.is_ascii() {
        return value.to_ascii_lowercase();
    }
    let mut out = String::with_capacity(value.len());
    for c in value.chars().flat_map(char::to_lowercase) {
        if ('\u{300}'..='\u{36f}').contains(&c) {
            continue;
        }
        match base(c) {
            Some(plain) => out.push_str(plain),
            None => out.push(c),
        }
    }
    out
}

/// The folded words of a search.
pub(super) fn words(query: &str) -> Vec<String> {
    fold(query).split_whitespace().map(str::to_owned).collect()
}

/// True when the task's title, notes or label names contain every word (each folded).
pub(super) fn contains(task: &Task, words: &[String], context: &Context) -> bool {
    let mut haystack = fold(&task.title);
    let mut missing: Vec<&String> = words
        .iter()
        .filter(|word| !haystack.contains(word.as_str()))
        .collect();
    if missing.is_empty() {
        return true;
    }
    haystack = fold(&task.notes);
    for id in &task.labels {
        if let Some(label) = context.label(id) {
            haystack.push('\n');
            haystack.push_str(&fold(&label.name));
        }
    }
    missing.retain(|word| !haystack.contains(word.as_str()));
    missing.is_empty()
}

/// Ids of the open tasks whose title, notes or label names contain every word of `query`, in
/// input order. A blank query finds nothing.
pub fn search(query: &str, tasks: &[Task], context: &Context) -> Vec<String> {
    let words = words(query);
    if words.is_empty() {
        return Vec::new();
    }
    tasks
        .iter()
        .filter(|task| !task.is_completed() && contains(task, &words, context))
        .map(|task| task.id.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_case_and_accents() {
        assert_eq!(fold("Crème Brûlée"), "creme brulee");
        assert_eq!(fold("STRASSE Straße"), "strasse strasse");
        assert_eq!(fold("ÆON Œuvre Łódź"), "aeon oeuvre lodz");
        assert_eq!(fold("Cafe\u{301}"), "cafe");
        assert_eq!(fold("Plain ASCII"), "plain ascii");
    }

    #[test]
    fn splits_words() {
        assert_eq!(words("  Milk   ÉGGS "), vec!["milk", "eggs"]);
        assert!(words("   ").is_empty());
    }
}
