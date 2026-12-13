//! Where things live in the account's folder. Hrefs are canonical paths
//! (`taskies_caldav::dav::canonical`); folders end with `/`.

use taskies_caldav::dav::canonical;
use taskies_domain::sync::Kind;

/// The folder of the attachments' bytes.
const FILES: &str = "files";

/// The canonical href of the account folder, with a trailing `/`.
pub fn root(url: &str) -> String {
    let mut href = canonical(url);
    if !href.ends_with('/') {
        href.push('/');
    }
    href
}

/// The folder of a kind's records: `<folder>/<kind>/`.
pub fn folder(url: &str, kind: Kind) -> String {
    format!("{}{}/", root(url), kind.as_str())
}

/// The file of a record: `<folder>/<kind>/<id>.json`, the id as one encoded segment.
pub fn file(url: &str, kind: Kind, id: &str) -> String {
    format!("{}{}.json", folder(url, kind), segment(id))
}

/// The file of an attachment's bytes: `<folder>/files/<id>`.
pub fn blob(url: &str, id: &str) -> String {
    format!("{}{FILES}/{}", root(url), segment(id))
}

/// The folders to make (`MKCOL`) before the first sync, parents first: the account folder, a
/// folder per kind, and `files/`.
pub fn folders(url: &str) -> Vec<String> {
    let root = root(url);
    let mut hrefs = vec![root.clone()];
    hrefs.extend(Kind::ALL.iter().map(|kind| folder(url, *kind)));
    hrefs.push(format!("{root}{FILES}/"));
    hrefs
}

/// An id as one path segment: every byte but RFC 3986 unreserved ones as `%XX`, so `/` and
/// `..` never leave the folder (`.json` follows every id, so no segment is `.` or `..`).
fn segment(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    for byte in id.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    if out.bytes().all(|byte| byte == b'.') {
        // Only for blobs, which have no suffix: `.` and `..` would name a folder.
        return out.replace('.', "%2E");
    }
    out
}
