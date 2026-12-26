//! A transport's `pathname`, written as the URL Standard's `pathname` setter writes a special URL's
//! path, but for `|` (spec 15.40).
//!
//! This is the setter's basic URL parser from its path start state. ASCII tabs and newlines are
//! removed first. A first `/` or `\` starts the path, and every other `\` reads as `/`. A
//! single-dot or double-dot path segment is resolved, `%2e` in any ASCII case among its spellings.
//! Each code point of the path percent-encode set is written as the percent-encoding of its UTF-8
//! octets, in upper case (RFC 3986 §2.1). `|` is written `%7C` as well: the URL Standard keeps it,
//! but a Chromium page writes it `%7C`, so a server that kept it would be reached by no Chromium
//! page. Every other character is kept as given, a `%` among them.
//!
//! The other sides port the same rule by hand: the TypeScript side's `pathnameOf` and the C#
//! side's `UrlPath`. No side calls its platform's setter.

use core::fmt::Write as _;

use crate::failures::escaped::escaped_of;

#[cfg(test)]
mod tests;

// whether `segment` is a single-dot path segment: `.` or `%2e`, in any ASCII case
fn is_single_dot(segment: &str) -> bool {
    segment == "." || segment.eq_ignore_ascii_case("%2e")
}

// whether `segment` is a double-dot path segment: `..`, `.%2e`, `%2e.` or `%2e%2e`, in any ASCII
// case
fn is_double_dot(segment: &str) -> bool {
    segment.len() <= 6
        && matches!(
            segment.to_ascii_lowercase().as_str(),
            ".." | ".%2e" | "%2e." | "%2e%2e"
        )
}

// whether `character` is written percent-encoded: the path percent-encode set, and `|`
fn is_encoded(character: char) -> bool {
    matches!(
        character,
        '\u{0}'..='\u{1f}' | ' ' | '"' | '#' | '<' | '>' | '?' | '^' | '`' | '{' | '|' | '}'
    ) || character > '~'
}

// appends `character` to `segment`, percent-encoded where the rule writes it so
fn push_written(segment: &mut String, character: char) {
    if !is_encoded(character) {
        segment.push(character);

        return;
    }

    let mut octets = [0_u8; 4];

    for octet in character.encode_utf8(&mut octets).bytes() {
        // a String takes every write
        write!(segment, "%{octet:02X}").ok();
    }
}

/// The path `pathname` writes, as the URL Standard's `pathname` setter writes a special URL's path,
/// `|` written `%7C` (spec 15.40); none where that path holds `%00`, which no Bead server takes.
#[must_use]
pub fn pathname_of(pathname: &str) -> Option<String> {
    let mut path = String::with_capacity(pathname.len().saturating_add(1));
    let mut segment = String::new();
    let mut characters = pathname
        .chars()
        .filter(|character| !matches!(character, '\t' | '\n' | '\r'))
        .peekable();

    // * the path start state: a first `/` or `\` starts the path, and is read no further
    characters.next_if(|character| matches!(character, '/' | '\\'));

    loop {
        let next = characters.next();
        let is_end = next.is_none();

        if let Some(character) = next.filter(|character| !matches!(character, '/' | '\\')) {
            push_written(&mut segment, character);

            continue;
        }

        if is_double_dot(&segment) {
            // ! each segment starts at its `/`, and none holds another
            if let Some(last) = path.rfind('/') {
                path.truncate(last);
            }

            if is_end {
                path.push('/');
            }
        } else if is_single_dot(&segment) {
            if is_end {
                path.push('/');
            }
        } else {
            path.push('/');
            path.push_str(&segment);
        }

        segment.clear();

        if is_end {
            break;
        }
    }

    (!path.contains("%00")).then_some(path)
}

/// What refuses `pathname`, whose path holds `%00`: the given `pathname` escaped as a JSON string
/// holds it (spec 7.7), in the words every side says.
#[must_use]
pub fn pathname_refusal_of(pathname: &str) -> String {
    format!(
        "the pathname \"{}\" writes a path that holds %00, which no Bead server takes",
        escaped_of(pathname)
    )
}
