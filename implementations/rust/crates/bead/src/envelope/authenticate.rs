//! The protocol's own procedure, `authenticate`, and its payloads (spec 13.13, 16.3).

use core::time::Duration;

use bytes::Bytes;

use crate::service::identity::Procedure;

#[cfg(test)]
mod tests;

/// The protocol's own procedure (spec 16.3), as a side declares it to its registry.
pub(crate) fn authenticate_procedure() -> Procedure {
    Procedure {
        service_id: 0,
        procedure_id: 1,
        service_revision: 1,
        procedure_name: "authenticate".to_owned(),
        procedure_kind: None,
        maximum_payload_bytes: Some(65_535),
        deprecation: None,
    }
}

/// The bytes of an authentication's request.
pub(crate) fn authentication_of(token: &str) -> Bytes {
    Bytes::from(format!("Bearer {token}"))
}

/// The time a verified session has left, as its authentication answers it.
pub(crate) fn time_left_bytes_of(end: i64, now: i64) -> [u8; 4] {
    let left = end.saturating_sub(now).clamp(0, i64::from(i32::MAX));

    u32::try_from(left).unwrap_or(0).to_be_bytes()
}

/// The token of an authentication's payload (spec 13.13): `Bearer`, one space and the token.
pub(crate) fn access_token_of(payload: &[u8]) -> Option<&str> {
    let (scheme, token) = core::str::from_utf8(payload).ok()?.split_once(' ')?;

    (scheme.eq_ignore_ascii_case("bearer") && is_access_token(token)).then_some(token)
}

/// Whether `token` is a bearer token's, by RFC 6750's `b64token`.
pub(crate) fn is_access_token(token: &str) -> bool {
    let bare = token.trim_end_matches('=');

    !bare.is_empty()
        && bare
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._~+/-".contains(&byte))
}

/// The time an authentication's answer says its session has left; none for any other bytes.
pub(crate) fn time_left_of(payload: &[u8]) -> Option<Duration> {
    <[u8; 4]>::try_from(payload)
        .ok()
        .map(u32::from_be_bytes)
        .filter(|left| i32::try_from(*left).is_ok())
        .map(|left| Duration::from_millis(u64::from(left)))
}
