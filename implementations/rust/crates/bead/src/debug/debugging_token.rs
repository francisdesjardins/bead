//! Who reads a debugging point (debugging 14.11; decision 0065): the token its application gives, as
//! the credentials any server of Bead's takes. It knows no source, no record and no transport.

use core::time::Duration;
use std::sync::Arc;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::credentials::{AccessTokenVerifier, Credentials};
use crate::failures::errors::ProgrammerError;
use crate::runtime::clock::{SharedClock, milliseconds_since_epoch};

#[cfg(test)]
mod tests;

/// The least a point's token holds (debugging 14.11).
const LEAST_TOKEN_LENGTH: usize = 32;

/// How long the session a token opens lasts: a day.
const SESSION_LIFE: Duration = Duration::from_hours(24);

/// Who the point's sessions are of, and for: names of its own, since it alone reads them.
const AUDIENCE: &str = "bead-debugging";
const SUBJECT: &str = "tool";

// whether `token` is of RFC 6750 §2.1's `b64token`, as spec 13.13 reads one, and long enough
fn is_token(token: &str) -> bool {
    let body = token.trim_end_matches('=');

    token.len() >= LEAST_TOKEN_LENGTH
        && !body.is_empty()
        && body
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._~+/".contains(&byte))
}

fn digest_of(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

// ! digests, compared in constant time: neither the token's text nor its length shows in how long
// a refusal takes
fn is_one(first: &[u8; 32], second: &[u8; 32]) -> bool {
    first
        .iter()
        .zip(second)
        .fold(0_u8, |difference, (held, given)| {
            difference | (held ^ given)
        })
        == 0
}

// what a token opens: a session of a day by `clock`, or none for any other than the one expected
fn claims_of(given: &str, (expected, clock): (&[u8; 32], &SharedClock)) -> Option<Value> {
    let ends = milliseconds_since_epoch(clock.wall())
        .div_euclid(1_000)
        .saturating_add(i64::try_from(SESSION_LIFE.as_secs()).unwrap_or(i64::MAX));

    is_one(&digest_of(given), expected)
        .then(|| json!({ "aud": AUDIENCE, "exp": ends, "iss": AUDIENCE, "sub": SUBJECT }))
}

/// The credentials of a point read with `token` alone, or why it is none: too short, or off its
/// grammar, in words that never hold it.
pub(crate) fn debugging_credentials_of(
    token: &str,
    clock: &SharedClock,
) -> Result<Credentials, ProgrammerError> {
    if !is_token(token) {
        return Err(ProgrammerError::new(format!(
            "a debugging point's token is {LEAST_TOKEN_LENGTH} characters at least, of an access token's grammar"
        )));
    }

    let expected = digest_of(token);
    let clock = Arc::clone(clock);

    Ok(Credentials {
        audiences: vec![AUDIENCE.to_owned()],
        verify_access_token: Some(AccessTokenVerifier::new(move |given, _signal| {
            let claims = claims_of(&given, (&expected, &clock));

            async move { Ok(claims) }
        })),
        ..Credentials::default()
    })
}
