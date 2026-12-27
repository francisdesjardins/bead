use serde_json::Value;

use crate::testing::vectors;

use super::{access_token_of, authentication_of, time_left_bytes_of, time_left_of};

fn bytes_of(vector: &Value) -> Vec<u8> {
    vector["bytes"]
        .as_str()
        .unwrap()
        .split_ascii_whitespace()
        .map(|byte| u8::from_str_radix(byte, 16).unwrap())
        .collect()
}

#[test]
fn reads_and_writes_each_authentication_of_spec_vectors_json_and_each_of_its_answers() {
    for vector in vectors::of("authentications").unwrap() {
        let vector: Value = vector;
        let bytes = bytes_of(&vector);
        let token = vector["token"].as_str();

        assert_eq!(access_token_of(&bytes), token, "{}", vector["name"]);

        if let Some(token) = token.filter(|_| vector.get("written").is_none()) {
            assert_eq!(
                authentication_of(token).as_ref(),
                bytes,
                "{}",
                vector["name"]
            );
        }
    }

    for vector in vectors::of("authenticationAnswers").unwrap() {
        let vector: Value = vector;
        let bytes = bytes_of(&vector);

        if let Some(end) = vector["endsIn"].as_i64() {
            let left = u64::try_from(end.clamp(0, i64::from(i32::MAX))).unwrap();

            assert_eq!(
                time_left_bytes_of(end, 0),
                bytes.as_slice(),
                "{}",
                vector["name"]
            );
            assert_eq!(
                time_left_of(&bytes),
                Some(core::time::Duration::from_millis(left))
            );
        } else {
            assert!(time_left_of(&bytes).is_none(), "{}", vector["name"]);
        }
    }
}
