//! Who reads a debugging point.

use core::time::Duration;
use std::time::SystemTime;

use serde_json::json;

use super::{claims_of, digest_of};
use crate::runtime::clock::SharedClock;
use crate::testing::SteppingClock;

const TOKEN: &str = "a-token-that-only-this-test-knows";

// debugging 14.11
#[test]
fn a_token_opens_a_session_of_a_day_by_the_clock_it_is_given_and_any_other_opens_none() {
    let clock: SharedClock = SteppingClock::new(
        SystemTime::UNIX_EPOCH
            .checked_add(Duration::from_secs(5))
            .expect("an instant"),
    );
    let expected = digest_of(TOKEN);

    assert_eq!(
        claims_of(TOKEN, (&expected, &clock)),
        Some(
            json!({ "aud": "bead-debugging", "exp": 86_405, "iss": "bead-debugging", "sub": "tool" })
        )
    );

    let longer = format!("{TOKEN}=");
    let louder = TOKEN.to_uppercase();

    for other in ["", TOKEN.trim_start_matches('a'), &longer, &louder] {
        assert_eq!(claims_of(other, (&expected, &clock)), None, "{other}");
    }
}
