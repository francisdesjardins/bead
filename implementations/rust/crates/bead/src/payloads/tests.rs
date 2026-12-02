//! The payloads' codecs: raw bytes as they are, text in UTF-8 read strictly, a JSON value in its
//! canonical form, and a type of the application's own through it.

use std::collections::BTreeMap;
use std::error::Error;
use std::sync::Arc;

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{CodecRefusal, JsonCodec, JsonOf, PayloadCodec, RawCodec, TextCodec};
use crate::json::JsonRefusal;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Reading {
    name: String,
    value: f64,
}

#[test]
fn names_each_codec_by_its_encoding() {
    assert_eq!(
        [
            RawCodec.encoding(),
            TextCodec.encoding(),
            JsonCodec.encoding(),
            JsonOf::<Reading>::new().encoding()
        ],
        ["raw", "text", "json", "json"],
        "each by its encoding"
    );
}

#[test]
fn carries_raw_bytes_as_they_are_and_text_in_utf_8_read_strictly_its_byte_order_mark_kept() {
    let bytes = Bytes::from_static(&[0, 255, 7]);

    assert_eq!(
        RawCodec.decode(&bytes).ok(),
        Some(bytes.clone()),
        "raw read as it is"
    );
    assert_eq!(
        RawCodec.encode(&bytes).ok(),
        Some(bytes),
        "raw written as it is"
    );
    assert_eq!(
        TextCodec
            .decode(&Bytes::from_static("\u{feff}h\u{e9}".as_bytes()))
            .ok(),
        Some("\u{feff}h\u{e9}".to_owned()),
        "its byte order mark kept"
    );
    assert!(
        TextCodec
            .decode(&Bytes::from_static(&[0x68, 0xC3]))
            .is_err(),
        "a sequence cut short refused"
    );
    assert!(
        TextCodec
            .decode(&Bytes::from_static(&[0xED, 0xA0, 0x80]))
            .is_err(),
        "a surrogate refused"
    );
}

#[test]
fn writes_a_json_value_in_its_canonical_form_and_a_type_through_it() {
    let written = JsonCodec
        .encode(&json!({ "b": 1.0, "a": [true, null, "x"] }))
        .expect("written");

    assert_eq!(
        written.as_ref(),
        br#"{"a":[true,null,"x"],"b":1}"#,
        "its canonical form"
    );
    assert_eq!(
        JsonCodec.decode(&written).ok(),
        Some(json!({ "a": [true, null, "x"], "b": 1 })),
        "read again"
    );

    let codec = JsonOf::<Reading>::new();
    let reading = Reading {
        name: "t".to_owned(),
        value: 0.5,
    };
    let encoded = codec.encode(&reading).expect("written");

    assert_eq!(
        encoded.as_ref(),
        br#"{"name":"t","value":0.5}"#,
        "a type's value"
    );
    assert_eq!(
        codec.decode(&encoded).ok(),
        Some(reading),
        "read back as its type"
    );
    assert!(
        codec
            .encode(&Reading {
                name: "t".to_owned(),
                value: f64::NAN,
            })
            .is_err(),
        "a double that is not finite refused"
    );
    assert!(
        codec.decode(&Bytes::from_static(br#"{"name":1}"#)).is_err(),
        "a value not of its type refused"
    );
}

// ── The Rust side's own ───────────────────────────────────────────────────────

// no counterpart: a codec of the application's own type through serde, which no other side holds;
// its refusals say spec 17.2's reasons, serde's words in their cause, and a value not of its type,
// the application's, says words of its own, "not its type"
#[test]
fn says_its_reason_alone_a_refusal_s_words_of_serde_kept_in_its_cause() {
    let codec = JsonOf::<Reading>::new();
    let not_its_type = codec
        .decode(&Bytes::from_static(br#"{"name":1}"#))
        .expect_err("a value not of its type");
    let no_value = JsonOf::<BTreeMap<(u8, u8), u8>>::new()
        .encode(&BTreeMap::from([((1, 2), 3)]))
        .expect_err("a map whose keys are not strings");
    let not_utf_8 = TextCodec
        .decode(&Bytes::from_static(&[0xFF]))
        .expect_err("not UTF-8");

    for (refusal, reason) in [
        (&not_its_type, "not its type"),
        (&no_value, "no JSON value"),
        (&not_utf_8, "not UTF-8"),
    ] {
        assert_eq!(refusal.to_string(), reason, "its message, its reason");
        assert!(refusal.source().is_some(), "{reason}: a cause");
    }

    assert!(
        no_value
            .source()
            .is_some_and(|cause| cause.to_string().starts_with("no JSON value: ")),
        "serde's words in its cause: {:?}",
        no_value.source()
    );
    assert_eq!(
        CodecRefusal::new("not JSON"),
        CodecRefusal::new("not JSON").caused_by(Arc::new(JsonRefusal::NotJson)),
        "equal by their reasons"
    );
}

mod rest;
mod twins;

#[test]
fn a_typed_json_codecs_default_and_clone_keep_its_encoding_without_requiring_its_value_to_clone() {
    #[derive(Debug, PartialEq, Serialize, Deserialize)]
    struct Count {
        count: u32,
    }
    let codec = JsonOf::<Count>::default();
    let cloned = codec.clone();
    let value = Count { count: 7 };
    for codec in [codec, cloned] {
        assert_eq!(codec.encoding(), "json");
        assert_eq!(format!("{codec:?}"), "JsonOf");
        let written = codec.encode(&value).expect("written");
        assert_eq!(written, Bytes::from_static(br#"{"count":7}"#));
        assert_eq!(codec.decode(&written).expect("read"), value);
    }
}
