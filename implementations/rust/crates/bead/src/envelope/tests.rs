//! The envelope's tests: the headers a writer refuses, writing nothing, and a failure's detail cut
//! at its bound.

use bytes::Bytes;

use super::{
    ChunkHeader, Credential, CreditHeader, EnvelopeHeader, FailureHeader, FailureRecord,
    RequestHeader, ResultHeader, header_bytes_of, read_header, write_failure, write_header,
};
use crate::envelope::constants::{CredentialScheme, FailureScope, RouterSide};
use crate::router::types::LIMIT_DEFAULTS;
use crate::testing::hexadecimal;

mod fuzz;
mod redaction;
mod twins;
mod typed;
mod vectors;

const TWO_TO_53: u64 = 1 << 53;

fn request(credential: Option<Credential>) -> RequestHeader {
    RequestHeader {
        call_id: 3,
        service_id: 2,
        procedure_id: 1,
        destination_id: None,
        opens_subscription: false,
        paced: false,
        total: None,
        credential,
    }
}

fn result(credential: Option<Credential>) -> ResultHeader {
    ResultHeader {
        call_id: 2,
        total: None,
        credential,
    }
}

// spec 4.10
#[test]
fn refuses_to_write_a_header_and_writes_nothing() {
    let unwritable = [
        (
            "a call id of 0",
            EnvelopeHeader::Result(ResultHeader {
                call_id: 0,
                ..result(None)
            }),
            "callId is an integer from 1 to 4294967295, got 0",
        ),
        (
            "a service id of 0",
            EnvelopeHeader::Request(RequestHeader {
                service_id: 0,
                procedure_id: 2,
                ..request(None)
            }),
            "serviceId is an integer from 1 to 65535, got 0",
        ),
        (
            "a procedure id of 0",
            EnvelopeHeader::Request(RequestHeader {
                procedure_id: 0,
                ..request(None)
            }),
            "procedureId is an integer from 1 to 65535, got 0",
        ),
        (
            "a destination id of 0",
            EnvelopeHeader::Request(RequestHeader {
                destination_id: Some(0),
                ..request(None)
            }),
            "destinationId is an integer from 1 to 4294967295, got 0",
        ),
        (
            "a request paced that opens no subscription",
            EnvelopeHeader::Request(RequestHeader {
                paced: true,
                ..request(None)
            }),
            "a 0x10 header paces nothing: a request that opens a subscription does, or a credit",
        ),
        (
            "an offset of 2^53",
            EnvelopeHeader::Chunk(ChunkHeader {
                call_id: 7,
                offset: TWO_TO_53,
                is_last: true,
            }),
            "offset is a whole number from 0 to 2⁵³ − 1, got 9007199254740992",
        ),
        (
            "an end of 2^53",
            EnvelopeHeader::Credit(CreditHeader {
                call_id: 7,
                credit_end: TWO_TO_53,
                paced: false,
            }),
            "creditEnd is a whole number from 0 to 2⁵³ − 1, got 9007199254740992",
        ),
        (
            "a total of 2^53",
            EnvelopeHeader::Result(ResultHeader {
                call_id: 3,
                total: Some(TWO_TO_53),
                credential: None,
            }),
            "total is a whole number from 0 to 2⁵³ − 1, got 9007199254740992",
        ),
    ];

    for (name, header, words) in unwritable {
        let mut written = Vec::new();
        let refusal = write_header(&header, &mut written).expect_err(name);

        assert!(
            refusal.message().starts_with(words),
            "{name}: refused as {}",
            refusal.message()
        );
        assert!(written.is_empty(), "{name}: nothing written");
    }
}

// a platform's shape: what the other sides refuse besides, no value here holds. An OPAQUE token of
// 16 zero bytes: SessionToken refuses it as it is made. A JWT of a character past U+00FF: a JWT is
// its bytes. A negative offset, end or total: a u64 holds none
// spec 4.10
#[test]
fn refuses_a_credential_its_kind_does_not_take_or_its_scheme_does_not_hold() {
    let unwritable = [
        (
            "NONE on a request",
            EnvelopeHeader::Request(request(Some(Credential::None))),
        ),
        (
            "a JWT on a result",
            EnvelopeHeader::Result(result(Some(Credential::Jwt(Bytes::from_static(b"a"))))),
        ),
        (
            "ELSEWHERE on a failure",
            EnvelopeHeader::Failure(FailureHeader {
                call_id: 2,
                credential: Some(Credential::Elsewhere),
            }),
        ),
        (
            "a scheme to come on a result",
            EnvelopeHeader::Result(result(Some(Credential::ToCome {
                scheme: CredentialScheme::new(4),
                bytes: Bytes::new(),
            }))),
        ),
        (
            "a JWT of no character",
            EnvelopeHeader::Request(request(Some(Credential::Jwt(Bytes::new())))),
        ),
        (
            "a JWT of 1,005 characters",
            EnvelopeHeader::Request(request(Some(Credential::Jwt(Bytes::from(vec![
                b'a';
                1_005
            ]))))),
        ),
        (
            "a scheme to come numbered as one the protocol names",
            EnvelopeHeader::Request(request(Some(Credential::ToCome {
                scheme: CredentialScheme::JWT,
                bytes: Bytes::from_static(b"a"),
            }))),
        ),
    ];

    for (name, header) in unwritable {
        let mut written = Vec::new();

        assert!(
            write_header(&header, &mut written).is_err(),
            "{name}: refused"
        );
        assert!(
            header_bytes_of(&header).is_err(),
            "{name}: refused as it is sized"
        );
        assert!(written.is_empty(), "{name}: nothing written");
    }
}

// spec 4.4, 5.2: a block whose padding is not zero is refused for its scheme or its length first,
// as the other sides refuse it
#[test]
fn refuses_a_credential_for_its_scheme_or_its_length_before_its_padding() {
    let refusal_of = |text: &str| {
        let bytes = hexadecimal::bytes_of(text).expect("a header in hexadecimal");

        read_header(&bytes, RouterSide::Server)
            .expect_err(text)
            .detail()
            .to_owned()
    };

    assert_eq!(
        refusal_of("A1 11 08 04  00 00 00 03  00 02 00 01  61  00 00 01"),
        "an answer announces OPAQUE or NONE, not JWT"
    );
    assert_eq!(
        refusal_of(
            "A1 10 08 08  00 00 00 03  00 02 00 01  00 01 00 0F  01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F  01"
        ),
        "an OPAQUE token is 16 bytes, not 15"
    );
}

fn detail_of(detail: &str) -> String {
    let record = write_failure(
        &FailureRecord {
            code: core::num::NonZeroU16::MIN,
            scope: FailureScope::Protocol,
            detail: detail.to_owned(),
            relays: 0,
        },
        usize::try_from(LIMIT_DEFAULTS.maximum_detail_bytes).unwrap_or(usize::MAX),
    );

    String::from_utf8(record.get(4..).unwrap_or_default().to_vec()).expect("a detail in UTF-8")
}

#[expect(
    clippy::disallowed_methods,
    reason = "the test repeats its own string a bounded number of times"
)]
fn letters(count: usize) -> String {
    "a".repeat(count)
}

// spec 7.4
#[test]
fn cuts_the_detail_at_the_limit_at_a_character_s_boundary() {
    assert_eq!(
        LIMIT_DEFAULTS.maximum_detail_bytes, 1_024,
        "the bound by default"
    );
    assert_eq!(
        detail_of(&letters(1_100)),
        letters(1_024),
        "cut at the bound"
    );
    assert_eq!(
        detail_of(&format!("{}é", letters(1_022))),
        format!("{}é", letters(1_022)),
        "a character that ends at the bound kept"
    );
    assert_eq!(
        detail_of(&format!("{}é", letters(1_023))),
        letters(1_023),
        "one across it dropped"
    );
    assert_eq!(
        detail_of(&format!("{}€", letters(1_022))),
        letters(1_022),
        "three bytes across it"
    );
    assert_eq!(
        detail_of(&format!("{}😀", letters(1_021))),
        letters(1_021),
        "four bytes across it"
    );
    assert_eq!(
        detail_of(&format!("{}😀", letters(1_020))),
        format!("{}😀", letters(1_020)),
        "four bytes that end at it"
    );
    assert_eq!(detail_of(""), "", "no detail");

    let record = FailureRecord {
        code: core::num::NonZeroU16::MIN,
        scope: FailureScope::Protocol,
        detail: "abcdef".to_owned(),
        relays: 0,
    };

    assert_eq!(
        hexadecimal::text_of(&write_failure(&record, 3)),
        "00 01 00 00 61 62 63",
        "cut at a bound of its own"
    );
}

// a platform's shape: a Rust string holds no surrogate alone, so one a side's text held arrives as
// U+FFFD, the replacement a UTF-16 decoder gives it, and is written as its three bytes
// spec 7.4
#[test]
fn writes_a_lone_surrogate_as_u_fffd() {
    let detail = String::from_utf16_lossy(&[0x61, 0xD800, 0x62]);
    let record = FailureRecord {
        code: core::num::NonZeroU16::new(19).expect("19 is no zero"),
        scope: FailureScope::Protocol,
        detail,
        relays: 0,
    };

    assert_eq!(
        hexadecimal::text_of(&write_failure(&record, 1_024)),
        "00 13 00 00 61 EF BF BD 62",
        "the surrogate written as U+FFFD"
    );
}

// the envelope's codec is internal on every side (decision 0047): the root offers none of it, and
// the workspace's own members reach it through `internal`
#[test]
fn refuses_the_envelope_codec_at_the_root() {
    let consumer = crate::testing::surface::Consumer::new();

    for name in ["read_envelope", "write_envelope"] {
        consumer.refuses(
            &format!("pub fn check() {{ let _ = bead::{name}; }}"),
            ("E0425", name),
        );
    }

    consumer.accepts(
        "pub fn check() { let _ = (bead::internal::read_envelope, bead::internal::write_envelope); let _ = bead::internal::ReadEnvelopeOptions::default(); }",
    );
}
