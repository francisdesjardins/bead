//! Spec 12.2's ranges and first refusal, and 15.11's whole-envelope builds.

use bead::RouterLimitsOptions;
use bead::internal::{limits_of, whole_envelope_limits_of};
use bead::testing::files;
use core::time::Duration;
use serde_json::Value;

// spec 12.2, 15.11
#[test]
fn plays_every_limit_case_but_those_a_row_of_the_support_matrix_excuses_this_side_from() {
    let file: Value = files::read("limits.json").expect("limits file");
    for entry in file["cases"].as_array().expect("cases") {
        if entry["differs"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["language"] == "Rust"))
        {
            continue;
        }
        let name = entry["name"].as_str().expect("case name");
        let mut given = RouterLimitsOptions::default();
        for (key, value) in entry["given"].as_object().expect("given") {
            let value = value.as_u64().expect("a playable integer");
            match key.as_str() {
                "bufferedBytesBudget" => given.buffered_bytes_budget = Some(value),
                "chunkBytes" => given.chunk_bytes = Some(value),
                "maximumAnsweringCalls" => given.maximum_answering_calls = Some(value),
                "maximumChunkRuns" => given.maximum_chunk_runs = Some(value),
                "maximumDetailBytes" => given.maximum_detail_bytes = Some(value),
                "maximumEnvelopeBytes" => given.maximum_envelope_bytes = Some(value),
                "maximumPayloadBytes" => given.maximum_payload_bytes = Some(value),
                "maximumTransfers" => given.maximum_transfers = Some(value),
                "windowBytes" => given.window_bytes = Some(value),
                "transferInactivityTimeout" => {
                    given.transfer_inactivity_timeout = Some(Duration::from_millis(value));
                }
                _ => panic!("unknown limit {key}"),
            }
        }
        let result = if entry["builder"] == "wholeEnvelope" {
            whole_envelope_limits_of(&given).and_then(|whole| limits_of(&whole))
        } else {
            limits_of(&given)
        };
        if entry["outcome"] == "taken" {
            let held = result.unwrap_or_else(|reason| panic!("{name}: {reason}"));
            for (key, expected) in entry["held"].as_object().expect("held") {
                let value = match key.as_str() {
                    "bufferedBytesBudget" => held.buffered_bytes_budget,
                    "chunkBytes" => held.chunk_bytes,
                    "maximumAnsweringCalls" => held.maximum_answering_calls,
                    "maximumChunkRuns" => held.maximum_chunk_runs,
                    "maximumDetailBytes" => held.maximum_detail_bytes,
                    "maximumEnvelopeBytes" => held.maximum_envelope_bytes,
                    "maximumPayloadBytes" => held.maximum_payload_bytes,
                    "maximumTransfers" => held.maximum_transfers,
                    "windowBytes" => held.window_bytes,
                    _ => panic!("unknown held limit {key}"),
                };
                assert_eq!(value, expected.as_u64().expect("held integer"), "{name}");
            }
        } else {
            let reason = result.expect_err(name).to_string();
            if let Some(rule) = entry["rule"].as_str() {
                let words = match rule {
                    "chunkWithinEnvelope" => "a chunk's envelope is an envelope at most",
                    "windowOfTwoChunks" => {
                        "a window holds two chunks at least, so a sender waits for no credit it is owed"
                    }
                    "payloadWithinBudget" => {
                        "a payload fits in the budget of the transfers received"
                    }
                    _ => panic!("unknown rule {rule}"),
                };
                assert_eq!(
                    reason,
                    format!("the router's limits do not hold together: {words}"),
                    "{name}"
                );
            } else {
                let limit = entry["names"].as_str().expect("named limit");
                let prefix = if entry["builder"] == "wholeEnvelope" && limit == "maximumTransfers" {
                    format!("a transport of whole envelopes carries no transfer: {limit}")
                } else {
                    format!("{limit} is a whole number from ")
                };
                assert!(reason.starts_with(&prefix), "{name}: {reason}");
            }
        }
    }
}
