//! An error as one line of a program shows it.

use std::io;

use super::error_line_of;
use crate::envelope::constants::{ProtocolCode, RouterSide};
use crate::failures::errors::CallError;
use crate::failures::failure::Failure;
use crate::testing::vectors;

const DETAIL: &str = concat!(
    r#"{"bounds":{"lte":10},"fieldPath":"from","message":"must be less than or equal to 10","ruleId":"int32.lte"}"#,
    "\n",
    r#"{"more":0}"#
);

#[test]
fn gives_an_error_s_line_a_text_escaped_already_as_it_is_and_any_other_with_its_quotes_and_backslashes_left()
 {
    let refused =
        Failure::protocol(ProtocolCode::PAYLOAD_INVALID, RouterSide::Server).saying(DETAIL);

    for line in [
        error_line_of(&refused),
        error_line_of(&CallError::Failure(refused.clone())),
    ] {
        assert!(
            line.ends_with(" PAYLOAD_INVALID: from: must be less than or equal to 10 (int32.lte)"),
            "{line}"
        );
    }

    assert_eq!(
        error_line_of(&io::Error::other(
            "one\ntwo \u{1b}[31m \u{202e} \"three\" \\ four"
        )),
        r#"one\ntwo \u001b[31m \u202e "three" \ four"#
    );

    let entries: Vec<vectors::EscapedDetailVector> =
        vectors::of("escapedDetails").expect("escaped details");

    assert!(!entries.is_empty(), "the vectors hold escaped details");

    for vector in entries {
        assert_eq!(
            error_line_of(&io::Error::other(vector.escaped.clone())),
            vector.escaped,
            "{}",
            vector.name
        );
    }
}
