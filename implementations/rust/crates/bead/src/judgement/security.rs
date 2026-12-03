//! Whether a transport is secure (spec 13.4).
//!
//! Judged by what it is given, never by what a name resolves to: under TLS, its scheme `wss` or `https`; or on the loopback — a client by the host it
//! names, as the WHATWG URL Standard's host parser reads it, `localhost` or a name that ends in
//! `.localhost`, compared in ASCII lower case, an IPv4 address in 127.0.0.0/8, or `::1`, as the
//! W3C's Secure Contexts judges an origin potentially trustworthy; a server by the address it
//! listens on, an IP address written bare (spec 15.12), in 127.0.0.0/8 or `::1`, which that parser
//! reads alike. Any other leaves the machine in the clear, which a bearer credential never crosses
//! (RFC 6750 §5.3). As the other sides' `secure.ts` and `TransportSecurity.cs` judge it.

use crate::judgement::url_host::url_host_of;

#[cfg(test)]
mod tests;

/// Whether a host is on the loopback as the URL Standard's host parser reads it.
///
/// An IPv6 one is bracketed first when it is bare. On the loopback: `localhost`, a name that ends in `.localhost`, an IPv4 address
/// in 127.0.0.0/8, `127.0.0.1.` and `127.1` among them, or `::1`; never `localhost.`, which the
/// parser keeps as given, nor a host it fails on, one followed by a space among them, nor an IPv4
/// address mapped into IPv6, which no origin names so.
#[must_use]
pub fn is_loopback_host(host: &str) -> bool {
    let bracketed = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_owned()
    };
    let Some(parsed) = url_host_of(&bracketed) else {
        return false;
    };
    let parts: Vec<&str> = parsed.split('.').collect();
    let is_ipv4 = parts.len() == 4
        && parts.iter().all(|part| {
            (1..=3).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit())
        });

    is_localhost_name(&parsed) || parsed == "[::1]" || (is_ipv4 && parts.first() == Some(&"127"))
}

/// Whether a host is a localhost name as the URL Standard's host parser reads it: `localhost`, or
/// a name that ends in `.localhost`, compared in ASCII lower case; never `localhost.` nor a name
/// that ends in `.localhost.`, which the parser keeps as given. A client connects such a name to
/// the loopback itself, asking no resolver (spec 13.4).
pub(crate) fn is_localhost_name(host: &str) -> bool {
    url_host_of(host).is_some_and(|parsed| parsed == "localhost" || parsed.ends_with(".localhost"))
}

/// Whether a transport given these is secure: under TLS, or its host on the loopback.
#[must_use]
pub fn is_secure(is_tls: bool, host: Option<&str>) -> bool {
    is_tls || host.is_some_and(is_loopback_host)
}

/// Whether a broker's URL holds user information, read from its text before any parser reads it
/// (spec 15.26).
///
/// Its tabs and line breaks are removed first, as the URL Standard removes them. Two spans are then
/// read. The first follows the text's first `:`, or is the whole text where it holds none. The
/// second follows its scheme (RFC 3986 §3.1) where the text opens with one once its leading code
/// points U+0000 to U+0020, U+00A0 and U+FEFF are set aside, those alone, and opens that text
/// otherwise: `//user@host` is a network-path reference (RFC 3986 §4.2). Each span starts past the
/// run of `/` and `\` that opens it and ends before the next `/`, `?` or `#`. An `@` in either
/// span is user information, an empty one too.
#[must_use]
pub fn holds_user_information(url: &str) -> bool {
    let text: String = url
        .chars()
        .filter(|character| !matches!(character, '\t' | '\n' | '\r'))
        .collect();
    let first = text
        .split_once(':')
        .map_or(text.as_str(), |(_, after)| after);
    // ! set aside by code point, never by trim_start, whose set differs and keeps U+FEFF
    let rest = text.trim_start_matches(|character: char| {
        character <= '\u{20}' || character == '\u{a0}' || character == '\u{feff}'
    });
    let second = rest
        .split_once(':')
        .filter(|(scheme, _)| {
            !scheme.is_empty()
                && scheme.chars().all(|character| {
                    character.is_ascii_alphanumeric() || matches!(character, '+' | '-' | '.')
                })
        })
        .map_or(rest, |(_, after)| after);

    [first, second]
        .into_iter()
        .any(|span| authority_of(span).contains('@'))
}

// what a span holds of an authority: past the run of `/` and `\` that opens it, up to the next
// `/`, `?` or `#`
fn authority_of(span: &str) -> &str {
    span.trim_start_matches(['/', '\\'])
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
}
