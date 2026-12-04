//! Durations as people type them: `90`, `1:30`, `1h 30m`, `1h30`, `45 min`, `1.5h`, `2 hours`.

use crate::error::DomainError;

/// The longest duration `parse_duration` accepts, in minutes (a thousand hours).
pub const MAX_MINUTES: u32 = 60_000;

fn invalid() -> DomainError {
    DomainError::invalid("duration", "write a duration like 45m, 1h 30m, 1:30 or 90")
}

/// Minutes in one unit word, or `None` for a word that is no unit.
fn unit(word: &str) -> Option<u32> {
    match word {
        "h" | "hr" | "hrs" | "hour" | "hours" => Some(60),
        "m" | "min" | "mins" | "minute" | "minutes" => Some(1),
        _ => None,
    }
}

/// Reads a duration and returns whole minutes (rounded), at least 1. A bare number is minutes;
/// a bare number after hours is minutes too (`1h30`).
pub fn parse_duration(text: &str) -> Result<u32, DomainError> {
    let text = text.trim().to_lowercase();
    if text.is_empty() {
        return Err(invalid());
    }
    let minutes = if let Some((hours, rest)) = text.split_once(':') {
        let hours: u32 = hours.trim().parse().map_err(|_| invalid())?;
        let rest = rest.trim();
        if rest.len() != 2 {
            return Err(invalid());
        }
        let minutes: u32 = rest.parse().map_err(|_| invalid())?;
        if minutes >= 60 {
            return Err(invalid());
        }
        f64::from(hours) * 60.0 + f64::from(minutes)
    } else {
        words(&text)?
    };
    let rounded = minutes.round();
    if !(1.0..=f64::from(MAX_MINUTES)).contains(&rounded) {
        return Err(DomainError::invalid(
            "duration",
            format!("must be 1 minute to {} hours", MAX_MINUTES / 60),
        ));
    }
    // In range, so the cast is exact.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Ok(rounded as u32)
}

/// `1h 30m`, `1.5 hours`, `45`, `1h30`: numbers, each followed by an optional unit.
fn words(text: &str) -> Result<f64, DomainError> {
    let chars: Vec<char> = text.chars().collect();
    let mut index = 0;
    let mut total = 0.0;
    let mut previous: Option<u32> = None;
    while index < chars.len() {
        if chars[index].is_whitespace() {
            index += 1;
            continue;
        }
        let begin = index;
        while index < chars.len() && (chars[index].is_ascii_digit() || chars[index] == '.') {
            index += 1;
        }
        if begin == index {
            return Err(invalid());
        }
        let number: f64 = chars[begin..index]
            .iter()
            .collect::<String>()
            .parse()
            .map_err(|_| invalid())?;
        while index < chars.len() && chars[index].is_whitespace() {
            index += 1;
        }
        let word_start = index;
        while index < chars.len() && chars[index].is_alphabetic() {
            index += 1;
        }
        let word: String = chars[word_start..index].iter().collect();
        let size = if word.is_empty() {
            // A bare number is minutes: alone, or after hours.
            match previous {
                None | Some(60) => 1,
                Some(_) => return Err(invalid()),
            }
        } else {
            unit(&word).ok_or_else(invalid)?
        };
        if previous.is_some_and(|last| size >= last) {
            return Err(invalid());
        }
        previous = Some(size);
        total += number * f64::from(size);
    }
    Ok(total)
}
