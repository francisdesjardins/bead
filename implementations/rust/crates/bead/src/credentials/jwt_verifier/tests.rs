//! A `JWT`'s verification (spec 13.8): its algorithms by name, a key shaped for its own, a token
//! read without verifying, its audiences, and a token that is no token refused first.

use std::time::SystemTime;

use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

use super::{
    JwtAgainst, JwtAlgorithm, JwtKey, JwtRefusal, JwtVerdict, ReadJwt, assert_jwt_key,
    audiences_of, read_jwt, verify_jwt,
};
use crate::runtime::base64url;

mod twins;

#[test]
fn prints_a_verification_key_s_issuer_and_algorithm_without_its_key_material() {
    let key = key_of(&json!({
        "kty": "oct", "k": "private-key-material", "kid": "private-key-id"
    }));

    assert_eq!(
        format!("{key:?}"),
        "JwtKey { issuer: \"https://issuer.example\", algorithm: Hs256, .. }"
    );
}

fn part_of(value: &Value) -> String {
    base64url::encode(value.to_string().as_bytes())
}

fn key_of(jwk: &Value) -> JwtKey {
    JwtKey {
        algorithm: JwtAlgorithm::Hs256,
        issuer: "https://issuer.example".to_owned(),
        jwk: jwk.as_object().cloned().unwrap_or_default(),
    }
}

#[test]
fn names_its_two_algorithms_and_no_other() {
    assert_eq!(
        JwtAlgorithm::named("ES256"),
        Some(JwtAlgorithm::Es256),
        "ES256"
    );
    assert_eq!(
        JwtAlgorithm::named("HS256"),
        Some(JwtAlgorithm::Hs256),
        "HS256"
    );
    assert_eq!(JwtAlgorithm::named("none"), None, "none is none");
    assert_eq!(JwtAlgorithm::named("hs256"), None, "its name exactly");
    assert_eq!(JwtAlgorithm::Es256.as_str(), "ES256", "named back");
}

#[test]
fn refuses_a_key_not_shaped_for_its_algorithm_naming_its_issuer() {
    assert!(
        assert_jwt_key(&key_of(
            &json!({ "kty": "oct", "k": base64url::encode(&[7; 32]) })
        ))
        .is_ok(),
        "a secret of 32 bytes"
    );

    let refused =
        assert_jwt_key(&key_of(&json!({ "kty": "EC" }))).expect_err("an EC key for HS256");

    assert!(
        refused.message().contains("https://issuer.example"),
        "names its issuer: {}",
        refused.message()
    );
}

#[test]
fn reads_a_token_s_header_and_claims_verifying_nothing_and_none_of_what_is_no_token() {
    let token = format!(
        "{}.{}.{}",
        part_of(&json!({ "alg": "HS256", "kid": "k1" })),
        part_of(&json!({ "iss": "https://issuer.example", "aud": ["a", "b"] })),
        base64url::encode(b"signature")
    );
    let ReadJwt { header, claims } = read_jwt(token.as_bytes()).expect("a token read");

    assert_eq!(header.get("kid"), Some(&Value::from("k1")), "its header");
    assert_eq!(audiences_of(claims.get("aud")), ["a", "b"], "its audiences");
    assert_eq!(audiences_of(Some(&Value::from("a"))), ["a"], "one audience");
    assert!(audiences_of(None).is_empty(), "none");

    for refused in ["", "a.b", "a.b.c.d", "!.!.!"] {
        assert!(
            read_jwt(refused.as_bytes()).is_none(),
            "{refused:?} no token"
        );
    }
}

#[test]
fn refuses_what_is_no_token_before_any_key_is_tried() {
    let now = crate::testing::wall_now;
    let against = JwtAgainst {
        audiences: &[],
        keys: &[],
        now: &now,
    };

    assert_eq!(
        verify_jwt(b"not a token", &against).expect("judged"),
        JwtVerdict::Refused(JwtRefusal::Token),
        "refused as no token"
    );
    assert_eq!(
        JwtRefusal::Signature.to_string(),
        "signature",
        "a reason by its name"
    );
}

const HOLDING: &str = "sub alone, named by sub";

// the verdict vector that holds: its token, its keys, its audiences and its wall clock's reading
fn holding() -> (String, Vec<JwtKey>, Vec<String>, SystemTime) {
    verdict_named(HOLDING)
}

// spec 13.8
#[test]
fn takes_a_jwt_that_names_any_of_its_side_s_audiences_and_an_empty_list_as_none() {
    let (token, keys, audiences, now) =
        verdict_named("aud an array naming one of a set of audiences");
    let judge = |audiences: &[String]| {
        verify_jwt(
            token.as_bytes(),
            &JwtAgainst {
                audiences,
                keys: &keys,
                now: &|| now,
            },
        )
        .expect("judged")
    };

    assert!(matches!(judge(&audiences), JwtVerdict::Holds { .. }));
    assert_eq!(
        judge(&["https://bead.example".to_owned()]),
        JwtVerdict::Refused(JwtRefusal::Aud)
    );
    assert_eq!(judge(&[]), JwtVerdict::Refused(JwtRefusal::Aud));
}

// * the TypeScript side refuses a reading that is no whole number of milliseconds, its number's
// fault; a `SystemTime` holds nanoseconds, so this side holds a reading to the millisecond below it
#[test]
fn holds_a_reading_finer_than_a_millisecond_to_the_millisecond_below_it() {
    let (token, keys, audiences, now) = holding();
    let verdict = |reading: SystemTime| {
        let read = || reading;

        verify_jwt(
            token.as_bytes(),
            &JwtAgainst {
                audiences: &audiences,
                keys: &keys,
                now: &read,
            },
        )
        .expect("judged")
    };
    let finer = now
        .checked_add(core::time::Duration::from_micros(999))
        .expect("just short of a millisecond after the fixture's reading");

    assert!(matches!(verdict(now), JwtVerdict::Holds { .. }));
    assert_eq!(verdict(finer), verdict(now));
}

// the verdict vector `name`: its token, its keys, its audiences and its wall clock's reading
fn verdict_named(name: &str) -> (String, Vec<JwtKey>, Vec<String>, SystemTime) {
    let vectors: Vec<Value> = crate::testing::vectors::of("jwtVerdicts").expect("the vectors");
    let vector = vectors
        .into_iter()
        .find(|vector| vector.get("name") == Some(&Value::from(name)))
        .expect("the vector named");
    let text = |name: &str| {
        vector
            .get(name)
            .and_then(Value::as_str)
            .expect("a string")
            .to_owned()
    };
    let keys = vector
        .get("keys")
        .and_then(Value::as_array)
        .expect("its keys")
        .iter()
        .map(|key| JwtKey {
            algorithm: key
                .get("algorithm")
                .and_then(Value::as_str)
                .and_then(JwtAlgorithm::named)
                .expect("an algorithm"),
            issuer: key
                .get("issuer")
                .and_then(Value::as_str)
                .expect("an issuer")
                .to_owned(),
            jwk: key
                .get("jwk")
                .and_then(Value::as_object)
                .cloned()
                .expect("a jwk"),
        })
        .collect();
    let audiences = audiences_of(vector.get("audience"));
    let now = crate::testing::instants::instant_of(&text("now")).expect("an instant");

    (text("token"), keys, audiences, now)
}

#[test]
fn refuses_an_hs256_signature_of_the_wrong_byte_length_before_reading_the_clock() {
    let (token, keys, audiences, now) = holding();
    let reads = core::sync::atomic::AtomicUsize::new(0);
    let reading = || {
        reads.fetch_add(1, core::sync::atomic::Ordering::SeqCst);

        now
    };
    let against = JwtAgainst {
        audiences: &audiences,
        keys: &keys,
        now: &reading,
    };
    let (signed, signature) = token.rsplit_once('.').expect("three parts");
    let signature = base64url::decode(signature.as_bytes()).expect("a signature");

    assert_eq!(signature.len(), 32, "an HS256 signature");

    for length in [31_usize, 33] {
        let mut bytes = vec![0_u8; length];

        for (to, from) in bytes.iter_mut().zip(&signature) {
            *to = *from;
        }

        let malformed = format!("{signed}.{}", base64url::encode(&bytes));

        assert_eq!(
            verify_jwt(malformed.as_bytes(), &against).expect("judged"),
            JwtVerdict::Refused(JwtRefusal::Signature),
            "{length} bytes refused at signature"
        );
        assert_eq!(
            reads.load(core::sync::atomic::Ordering::SeqCst),
            0,
            "no clock read"
        );
    }

    assert!(
        matches!(
            verify_jwt(token.as_bytes(), &against).expect("judged"),
            JwtVerdict::Holds { .. }
        ),
        "its own holds"
    );
    assert_eq!(
        reads.load(core::sync::atomic::Ordering::SeqCst),
        1,
        "the clock read once"
    );
}

#[test]
fn reads_unverified_jwts_only_when_all_three_parts_decode() {
    let (token, ..) = holding();
    let mut parts = token.split('.');
    let (header, claims) = (
        parts.next().expect("a header"),
        parts.next().expect("claims"),
    );
    let encode = |text: &str| base64url::encode(text.as_bytes());

    for refused in [
        String::new(),
        "a.b".to_owned(),
        format!("{header}.{claims}.AA.extra"),
        format!("{}.{claims}.AA", encode("[]")),
        format!("{}.{claims}.AA", encode("no JSON")),
        format!("{header}.{}.AA", encode("[]")),
        format!("{header}.{}.AA", encode("no JSON")),
        format!("{header}.{claims}.*"),
    ] {
        assert!(
            read_jwt(refused.as_bytes()).is_none(),
            "{refused:?} not read"
        );
    }

    // * a one-byte signature is readable here: only the verifier judges its signature
    let ReadJwt {
        header: read_header,
        claims: read_claims,
    } = read_jwt(format!("{header}.{claims}.AA").as_bytes()).expect("read");
    let object = |part: &str| {
        serde_json::from_slice::<Value>(&base64url::decode(part.as_bytes()).expect("a part"))
            .expect("JSON")
    };

    assert_eq!(Value::Object(read_header), object(header), "its header");
    assert_eq!(Value::Object(read_claims), object(claims), "its claims");
}

// the header these tests sign under, as its JSON text
const HEADER: &str = r#"{"alg":"HS256","typ":"at+jwt"}"#;

// a token of header and claims, JSON texts as they are written, under the published HS256 key the
// vectors give its issuer: a text can hold what a JSON writer never writes, 1e400
fn signed_text(header: &str, claims: &str) -> String {
    let (_, keys, ..) = holding();
    let key = keys.first().expect("its HS256 key");
    let secret = key
        .jwk
        .get("k")
        .and_then(Value::as_str)
        .and_then(|k| base64url::decode(k.as_bytes()))
        .expect("its secret");
    let signing_input = format!(
        "{}.{}",
        base64url::encode(header.as_bytes()),
        base64url::encode(claims.as_bytes())
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(&secret).expect("an HMAC key");

    mac.update(signing_input.as_bytes());

    format!(
        "{signing_input}.{}",
        base64url::encode(&mac.finalize().into_bytes())
    )
}

#[test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test repeats its own string a bounded number of times"
)]
fn reads_a_token_s_parts_as_section_17_5_bounds_a_payload_no_number_past_the_largest_double_nested_64_deep_at_most()
 {
    let (token, keys, audiences, now) = holding();
    let claims = String::from_utf8(
        base64url::decode(token.split('.').nth(1).expect("its claims").as_bytes())
            .expect("base64url"),
    )
    .expect("UTF-8");
    let exp = format!(
        r#""exp":{}"#,
        read_jwt(token.as_bytes())
            .expect("read")
            .claims
            .get("exp")
            .expect("its exp")
    );
    // a member added to a JSON object's text, its value written as it is
    let beside = |text: &str, member: &str| {
        format!(
            "{},{member}}}",
            text.strip_suffix('}').expect("an object's text")
        )
    };
    // arrays nested levels deep, below the object that holds them
    let nested = |levels: usize| format!("{}{}", "[".repeat(levels), "]".repeat(levels));
    let reading = move || now;
    let against = JwtAgainst {
        audiences: &audiences,
        keys: &keys,
        now: &reading,
    };
    let refused = [
        signed_text(HEADER, &claims.replace(&exp, r#""exp":1e400"#)),
        signed_text(HEADER, &beside(&claims, r#""nbf":-1e400"#)),
        signed_text(HEADER, &beside(&claims, r#""x":[[{"y":1e400}]]"#)),
        signed_text(&beside(HEADER, r#""x":-1e400"#), &claims),
        signed_text(HEADER, &beside(&claims, &format!(r#""x":{}"#, nested(64)))),
        signed_text(&beside(HEADER, &format!(r#""x":{}"#, nested(64))), &claims),
    ];
    let holds = [
        signed_text(HEADER, &beside(&claims, &format!(r#""x":{}"#, nested(63)))),
        signed_text(&beside(HEADER, &format!(r#""x":{}"#, nested(63))), &claims),
        // * a bracket within a string opens nothing, and a number below the least double reads as 0
        signed_text(
            HEADER,
            &beside(&claims, &format!(r#""x":"{}","y":1e-400"#, nested(64))),
        ),
    ];

    assert!(claims.contains(&exp), "{claims} holds {exp}");

    for each in refused {
        assert!(read_jwt(each.as_bytes()).is_none(), "{each} not read");
        assert_eq!(
            verify_jwt(each.as_bytes(), &against).expect("judged"),
            JwtVerdict::Refused(JwtRefusal::Token),
            "{each} refused at token"
        );
    }

    for each in holds {
        assert!(read_jwt(each.as_bytes()).is_some(), "{each} read");
        assert!(
            matches!(
                verify_jwt(each.as_bytes(), &against).expect("judged"),
                JwtVerdict::Holds { .. }
            ),
            "{each} holds"
        );
    }
}

#[test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test repeats its own string a bounded number of times"
)]
fn reads_the_wall_clock_once_the_signature_verifies_so_a_verification_that_waits_past_a_token_s_end_refuses_it_at_exp()
 {
    let (token, keys, audiences, _) = holding();
    let claims = read_jwt(token.as_bytes()).expect("read").claims;
    let exp = claims.get("exp").and_then(Value::as_u64).expect("its exp");
    let reads = core::sync::atomic::AtomicUsize::new(0);
    // the reading taken as the signature verified stands for a wall clock that went past the
    // token's end meanwhile
    let reading = || {
        reads.fetch_add(1, core::sync::atomic::Ordering::SeqCst);

        // its end, exp plus 60 s, as its verdict gives it
        SystemTime::UNIX_EPOCH + core::time::Duration::from_secs(exp.saturating_add(60))
    };
    let against = JwtAgainst {
        audiences: &audiences,
        keys: &keys,
        now: &reading,
    };

    assert_eq!(
        (
            verify_jwt(token.as_bytes(), &against).expect("judged"),
            reads.load(core::sync::atomic::Ordering::SeqCst)
        ),
        (JwtVerdict::Refused(JwtRefusal::Exp), 1),
        "refused at exp, the clock read once"
    );

    // one refused before its signature verified reads none
    let (signed, _) = token.rsplit_once('.').expect("three parts");
    let forged = format!("{signed}.{}", "A".repeat(43));

    assert_eq!(
        (
            verify_jwt(forged.as_bytes(), &against).expect("judged"),
            reads.load(core::sync::atomic::Ordering::SeqCst)
        ),
        (JwtVerdict::Refused(JwtRefusal::Signature), 1),
        "refused at signature, no clock read"
    );
}

// ! a `String` holds no surrogate alone: the claim's value is read as null, which names nothing,
// where the TypeScript side keeps its string of one unit and the C# side its `JsonElement` (RFC
// 8259 §8.2), a row of docs/support.md
#[test]
fn reads_a_claim_holding_a_surrogate_alone_as_null_and_refuses_at_sub_a_token_whose_sub_holds_one()
{
    let (token, keys, audiences, now) = holding();
    let claims = String::from_utf8(
        base64url::decode(token.split('.').nth(1).expect("its claims").as_bytes())
            .expect("base64url"),
    )
    .expect("UTF-8");
    let alone = signed_text(
        HEADER,
        &format!(
            r#"{},"name":"\ud800","kept":"a😀"}}"#,
            claims.strip_suffix('}').expect("an object's text")
        ),
    );
    let reading = move || now;
    let against = JwtAgainst {
        audiences: &audiences,
        keys: &keys,
        now: &reading,
    };
    let JwtVerdict::Holds { claims: held, .. } =
        verify_jwt(alone.as_bytes(), &against).expect("judged")
    else {
        panic!("{alone} holds");
    };

    assert_eq!(held.get("name"), Some(&Value::Null), "a surrogate alone");
    assert_eq!(
        held.get("kept"),
        Some(&Value::String("a\u{1F600}".to_owned())),
        "a pair of surrogates, one character"
    );

    // its subject a surrogate alone: none named, refused as a token that names no subject is
    let unnamed = signed_text(
        HEADER,
        &claims.replace(r#""sub":"bob""#, r#""sub":"\ud800""#),
    );

    assert!(claims.contains(r#""sub":"bob""#), "its sub replaced");
    assert_eq!(
        verify_jwt(unnamed.as_bytes(), &against).expect("judged"),
        JwtVerdict::Refused(JwtRefusal::Sub),
        "refused at sub"
    );
}

// SEC 1 §3.2.2: a key of ES256 whose x and y name no point of P-256 is the application's fault,
// which fails the verification, as the other sides' import of it does; never the token's
#[test]
fn fails_a_verification_under_an_es256_key_whose_point_is_off_its_curve_after_judging_the_signature_s_length()
 {
    let (token, keys, audiences, now) = verdict_named("its twin, typed at+jwt");
    let reading = || now;
    let [key] = keys.as_slice() else {
        panic!("one key");
    };
    let y = base64url::decode(
        key.jwk
            .get("y")
            .and_then(Value::as_str)
            .expect("its y")
            .as_bytes(),
    )
    .expect("its y's bytes");
    let mut flipped = y;

    if let Some(last) = flipped.last_mut() {
        *last ^= 1;
    }

    // a bit of y flipped, then y past the field's prime
    let prime = [
        0xff_u8, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
        0xff, 0xff, 0xff,
    ];

    for y in [flipped, prime.to_vec()] {
        let mut off = key.clone();

        off.jwk
            .insert("y".to_owned(), Value::from(base64url::encode(&y)));
        assert_jwt_key(&off).expect("shaped for its algorithm");

        let keys = [off];
        let against = JwtAgainst {
            audiences: &audiences,
            keys: &keys,
            now: &reading,
        };
        let failed = verify_jwt(token.as_bytes(), &against).expect_err("the key's fault");

        assert!(
            failed.to_string().contains("point of P-256"),
            "named: {failed}"
        );

        // a signature of another length is refused at signature first, as on the other sides
        let (signed, _) = token.rsplit_once('.').expect("three parts");
        let short = format!("{signed}.{}", base64url::encode(&[1_u8; 63]));

        assert_eq!(
            verify_jwt(short.as_bytes(), &against).expect("judged"),
            JwtVerdict::Refused(JwtRefusal::Signature)
        );
    }
}

// The claims outlive both the signed text and the caller's JSON tree.
fn whole_claims() {
    let (original, keys, audiences, now) = holding();
    let mut expected = read_jwt(original.as_bytes())
        .expect("the source token")
        .claims;
    expected.insert("realm".to_owned(), json!({"roles": ["reader"]}));
    let signed = signed_text(HEADER, &Value::Object(expected.clone()).to_string());
    let verdict = verify_jwt(
        signed.as_bytes(),
        &JwtAgainst {
            audiences: &audiences,
            keys: &keys,
            now: &|| now,
        },
    )
    .expect("verified");
    drop(signed);
    drop(original);
    let JwtVerdict::Holds {
        claims, identifier, ..
    } = &verdict
    else {
        panic!("the token does not hold: {verdict:?}");
    };
    assert_eq!(claims, &expected);
    assert_eq!(claims["realm"]["roles"][0], "reader");
    assert!(matches!(identifier, super::JwtSessionIdentifier::Sub { sub, .. } if sub == "bob"));
    expected.insert("realm".to_owned(), json!({"roles": ["writer"]}));
    assert_eq!(claims["realm"]["roles"][0], "reader");
}

#[test]
fn gives_the_claims_set_of_a_token_that_holds_whole_past_its_document() {
    whole_claims();
}

#[test]
fn gives_the_claims_set_of_a_token_that_holds_whole_frozen_to_its_depth() {
    whole_claims();
    let consumer = crate::testing::surface::Consumer::new();
    consumer.refuses(
        "pub fn check(v: &bead::internal::JwtVerdict) { if let bead::internal::JwtVerdict::Holds { claims, .. } = v { claims.get_mut(\"realm\"); } }",
        ("E0596", "cannot borrow"),
    );
    consumer.refuses(
        "pub fn check(v: &bead::internal::JwtSessionIdentifier) { if let bead::internal::JwtSessionIdentifier::Sub { sub, .. } = v { sub.clear(); } }",
        ("E0596", "cannot borrow"),
    );
}

fn all_verdicts() {
    let vectors: Vec<Value> = crate::testing::vectors::of("jwtVerdicts").expect("the vectors");
    assert!(!vectors.is_empty(), "the JWT vector group has its entries");
    for vector in vectors {
        let name = vector["name"].as_str().expect("a name");
        let (token, keys, audiences, now) = verdict_named(name);
        let bytes = crate::testing::vectors::latin1_bytes_of(&token).expect("wire bytes");
        let verdict = verify_jwt(
            &bytes,
            &JwtAgainst {
                audiences: &audiences,
                keys: &keys,
                now: &|| now,
            },
        )
        .expect("judged");
        let got = match verdict {
            JwtVerdict::Refused(reason) => json!({"holds": false, "reason": reason.as_str()}),
            JwtVerdict::Holds {
                claims,
                end,
                identifier,
            } => {
                let identifier = match identifier {
                    super::JwtSessionIdentifier::Sid { issuer, sid } => {
                        json!({"issuer": issuer, "sid": sid})
                    }
                    super::JwtSessionIdentifier::Sub { issuer, sub } => {
                        json!({"issuer": issuer, "sub": sub})
                    }
                };
                json!({"holds": true, "claims": claims, "end": end, "identifier": identifier})
            }
        };
        // A claims tree already at its depth bound is canonicalized below no verdict wrapper.
        let canonical = |value: &Value| -> std::collections::BTreeMap<String, Vec<u8>> {
            value
                .as_object()
                .expect("a verdict object")
                .iter()
                .map(|(key, value)| {
                    (
                        key.clone(),
                        crate::json::write(value).expect("canonical member"),
                    )
                })
                .collect()
        };
        assert_eq!(canonical(&got), canonical(&vector["verdict"]), "{name}");
    }
}

#[test]
fn gives_each_jwt_its_verdict_name() {
    all_verdicts();
}

#[test]
fn gives_each_jwt_its_verdict() {
    all_verdicts();
}

#[test]
fn jwt_verification_diagnostics_name_the_audiences_and_key_count_without_reading_the_clock() {
    let audiences = vec!["a client".to_owned(), "a relay".to_owned()];
    let keys = vec![key_of(&json!({"kty":"oct", "k":"private key"}))];
    let against = JwtAgainst {
        audiences: &audiences,
        keys: &keys,
        now: &|| panic!("formatting reads no clock"),
    };
    assert_eq!(
        format!("{against:?}"),
        "JwtAgainst { audiences: [\"a client\", \"a relay\"], keys: 1, .. }"
    );
}
