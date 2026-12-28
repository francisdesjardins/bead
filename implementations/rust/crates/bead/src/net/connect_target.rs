//! The target a transport client's connect names over HTTP or over a WebSocket, read once before
//! anything of its connect moves (spec 13.4 and 15.15).
//!
//! Its host is read as the URL Standard's host parser reads a special scheme's host. A host that
//! holds a `:` and does not open with `[` is an IPv6 address, read in brackets as a URL writes one
//! (RFC 3986 §3.2.2). A host read outside a host name is refused as one the parser fails on. Its
//! port is from 1 to 65,535. Zero is refused before the host. The client then judges its security,
//! writes the URL it hands on, picks its dialer and names its target from what this reads, and
//! never reads the host given again. The other sides read alike: the TypeScript side's
//! `connectTargetOf` and the C# side's `ConnectTarget.Of`.

use crate::failures::errors::{ConnectError, ProgrammerError, TransportError};
use crate::net::security::{is_localhost_read, is_loopback_read};
use crate::net::url_host::{is_host_name, url_host_of};

#[cfg(test)]
mod tests;

/// The words that refuse a host. They name nothing of it: a host holding `@` may carry a password.
pub(crate) const NO_HOST: &str = "the host given is no host name a client dials";

/// A connect's target, as its transport client reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct ConnectTarget {
    /// Its host as its URL writes it, an IPv6 address bracketed.
    pub host: String,
    /// Its host without an IPv6 address's brackets: what it resolves or connects to.
    pub bare: String,
    /// Its port, as given.
    pub port: u16,
    /// Whether its host is on the loopback (spec 13.4).
    pub is_loopback: bool,
    /// Whether its host is a localhost name, which a client connects to the loopback itself,
    /// asking no resolver (spec 13.4).
    pub is_localhost_name: bool,
}

/// The target `host` and `port` name, read once.
///
/// # Errors
///
/// [`TransportError::Connect`] for a host the URL Standard's host parser fails on, or reads outside
/// a host name, in words that name nothing of it and with no cause.
/// A zero port gives `TransportError::Refused`.
pub fn connect_target_of(host: &str, port: u16) -> Result<ConnectTarget, TransportError> {
    if port == 0 {
        return Err(TransportError::Refused(ProgrammerError::new(
            "a connect's port is a whole number from 1 to 65535, not 0",
        )));
    }

    let bracketed = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_owned()
    };
    // ! no reading of the host as the refusal's cause: the words alone go with it (spec 15.15)
    let Some(read) = url_host_of(&bracketed).filter(|read| is_host_name(read)) else {
        return Err(TransportError::Connect(ConnectError::new(NO_HOST)));
    };
    let bare = read
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(&read)
        .to_owned();

    Ok(ConnectTarget {
        is_loopback: is_loopback_read(&read),
        is_localhost_name: is_localhost_read(&read),
        host: read,
        bare,
        port,
    })
}
