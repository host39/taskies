//! File handoff admits a small set of raster image formats, checked before staging.

pub(crate) fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name.trim() == name
        && !name.starts_with('.')
        && !name.contains(['/', '\\', ':'])
        && !name.contains("  ")
        && !name.chars().any(|character| {
            character.is_control()
                || (character != ' ' && character.is_whitespace())
                || matches!(
                    character,
                    '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
                )
        })
}

pub(crate) fn external_image(name: &str, mime: &str, data: &[u8]) -> bool {
    let Some((_, extension)) = name.rsplit_once('.') else {
        return false;
    };
    match (mime, extension.to_ascii_lowercase().as_str()) {
        ("image/png", "png") => data.starts_with(b"\x89PNG\r\n\x1a\n"),
        ("image/jpeg", "jpg" | "jpeg") => data.starts_with(b"\xff\xd8\xff"),
        ("image/gif", "gif") => data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a"),
        ("image/webp", "webp") => data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP"),
        _ => false,
    }
}

#[cfg(test)]
#[path = "../tests/attachments/policy.rs"]
mod tests;
