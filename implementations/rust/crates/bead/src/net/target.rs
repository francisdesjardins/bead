//! The target a transport client's connect names, over HTTP and over a WebSocket: its host as the
//! URL Standard's host parser reads it (spec 13.4), and its path as spec 15.40 writes its
//! `pathname`. A connect writes it before anything moves, so what refuses it leaves the client as
//! it was.

use std::sync::Arc;

use http::Uri;

use crate::errors::{ConnectError, TransportError};
use crate::judgement::url_path::{pathname_of, pathname_refusal_of};
use crate::net::racing::host_of;

/// What a connect's target is: its URL, and the host it resolves or connects to, bare.
pub(crate) struct Target {
    /// Its URL: the scheme, the host as its URL writes it, the port and the written path.
    pub(crate) url: Uri,
    /// Its host, an IPv6 address without its brackets.
    #[cfg_attr(
        not(feature = "websocket"),
        expect(
            dead_code,
            reason = "the WebSocket client's dial reads it; the HTTP client's connector reads its URL"
        )
    )]
    pub(crate) bare: String,
}

/// The target `scheme`, `host`, `port` and `pathname` name: the host read first, then the path
/// written, then the URL.
///
/// # Errors
///
/// A [`ConnectError`] for a host no URL can name, for a path that holds `%00`, and for a URL past
/// `http::Uri`'s length bound.
pub(crate) fn target_of(
    (scheme, host): (&str, &str),
    (port, pathname): (u16, &str),
) -> Result<Target, TransportError> {
    let (host, bare) = host_of(host)?;
    let Some(path) = pathname_of(pathname) else {
        return Err(TransportError::Connect(ConnectError::new(
            pathname_refusal_of(pathname),
        )));
    };
    let url = format!("{scheme}://{host}:{port}{path}")
        .parse::<Uri>()
        .map_err(|refused| {
            TransportError::Connect(ConnectError::caused(
                format!("{host} and a path of {} octets make no URL", path.len()),
                Arc::new(refused),
            ))
        })?;

    Ok(Target { url, bare })
}
