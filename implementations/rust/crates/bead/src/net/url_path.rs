//! A transport's `pathname`, and a broker's request target, held to RFC 3986 (spec 15.40, 15.26).
//!
//! A path is written as the URL Standard's `pathname` setter writes a special URL's: this is the
//! setter's basic URL parser from its path start state. ASCII tabs and newlines are removed first. A
//! first `/` or `\` starts the path, and every other `\` reads as `/`. A single-dot or double-dot
//! path segment is resolved, `%2e` in any ASCII case among its spellings.
//! Each code point of the path percent-encode set is written as the percent-encoding of its UTF-8
//! octets, in upper case (RFC 3986 §2.1). `[`, `]`, `|` and a `%` that opens no escape, which the
//! setter keeps and RFC 3986 leaves out of a path, are percent-encoded as well. Every other character
//! is kept, an escape as given.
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

// what a path percent-encodes past the C0 controls and below DEL: the URL Standard's path
// percent-encode set, and `[`, `]` and `|`, which RFC 3986 §3.3 leaves out of a path
const PATH_ENCODED: &str = " \"#<>?[]^`{|}";

// what a broker's query percent-encodes there: the special-query percent-encode set, and what RFC
// 3986 §3.4 leaves out of a query
const QUERY_ENCODED: &str = " \"#'<>[]^`{|}";

// `rest`, what follows a `%`, parted past the two hexadecimal digits of the escape that `%` opens;
// none where it opens none (RFC 3986 §2.1)
fn escape_of(rest: &str) -> Option<(&str, &str)> {
    rest.split_at_checked(2)
        .filter(|(digits, _)| digits.bytes().all(|digit| digit.is_ascii_hexdigit()))
}

// `text`, each character of `encoded`, each control, each past `~` and each `%` that opens no escape
// written percent-encoded
fn written_of(text: &str, encoded: &str) -> String {
    let mut written = String::with_capacity(text.len());
    let mut characters = text.chars();

    while let Some(character) = characters.next() {
        let is_kept = match character {
            '%' => escape_of(characters.as_str()).is_some(),
            _ => matches!(character, ' '..='~') && !encoded.contains(character),
        };

        if is_kept {
            written.push(character);

            continue;
        }

        let mut octets = [0_u8; 4];

        for octet in character.encode_utf8(&mut octets).bytes() {
            // a String takes every write
            write!(written, "%{octet:02X}").ok();
        }
    }

    written
}

// `text` without its ASCII tabs and newlines, as the URL Standard removes them first
fn without_tabs_or_breaks(text: &str) -> String {
    text.chars()
        .filter(|character| !matches!(character, '\t' | '\n' | '\r'))
        .collect()
}

/// The path `text` writes (spec 15.40), a `%00` kept as given.
#[must_use]
pub fn written_path_of(text: &str) -> String {
    let given = without_tabs_or_breaks(text);
    // * the path start state: a first `/` or `\` starts the path, and is read no further
    let opened = given.strip_prefix(['/', '\\']).unwrap_or(&given);
    let mut path = String::with_capacity(given.len().saturating_add(1));
    let mut segments = opened.split(['/', '\\']).peekable();

    while let Some(segment) = segments.next() {
        let is_end = segments.peek().is_none();

        if is_double_dot(segment) {
            // ! each segment starts at its `/`, and none holds another
            if let Some(last) = path.rfind('/') {
                path.truncate(last);
            }

            if is_end {
                path.push('/');
            }
        } else if is_single_dot(segment) {
            if is_end {
                path.push('/');
            }
        } else {
            path.push('/');
            path.push_str(&written_of(segment, PATH_ENCODED));
        }
    }

    path
}

/// The path `pathname` writes, as the URL Standard's `pathname` setter writes a special URL's path,
/// held to RFC 3986 §3.3 (spec 15.40); none where that path holds `%00`, which no Bead server takes.
#[must_use]
pub fn pathname_of(pathname: &str) -> Option<String> {
    let path = written_path_of(pathname);

    (!path.contains("%00")).then_some(path)
}

/// The request target a broker's WebSocket `url` writes (spec 15.26).
///
/// `url` is of the form its adapter judged. Its path is written as [`pathname_of`] writes one, but
/// it may hold `%00`; its query follows, held to RFC 3986 as well, and its fragment is left out.
#[must_use]
pub fn broker_target_of(url: &str) -> String {
    let removed = without_tabs_or_breaks(url);
    let text = removed.trim_end_matches(|character| character <= '\u{20}');
    let rest = text.split_once("://").map_or(text, |(_, rest)| rest);
    let rest = rest.split_once('#').map_or(rest, |(rest, _)| rest);
    let (named, query) = rest
        .split_once('?')
        .map_or((rest, None), |(named, query)| (named, Some(query)));
    let path = named.find('/').and_then(|start| named.get(start..));
    let mut target = written_path_of(path.unwrap_or_default());

    if let Some(query) = query {
        target.push('?');
        target.push_str(&written_of(query, QUERY_ENCODED));
    }

    target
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
