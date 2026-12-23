//! A client's `tls`, the twin of `tls.test.ts` and `TlsOptionsTests`: what it refuses as it is
//! read, each refusal in the order every side checks, and its key never written.

use super::*;
use crate::testing::tls::pki;
use rustls::client::danger::ServerCertVerifier;

#[test]
fn refuses_a_tls_private_key_whose_pem_label_is_valid_and_whose_der_is_not() {
    for label in ["PRIVATE KEY", "EC PRIVATE KEY", "RSA PRIVATE KEY"] {
        let tls = tls_of(
            (None, of("client-chain.pem")),
            Some(format!(
                "-----BEGIN {label}-----\nAAAA\n-----END {label}-----\n"
            )),
        );
        assert_eq!(refusal_of(&tls), "key reads as no key");
    }
}

// the PKI's file `name`; each one read, as what reads below holds
fn of(name: &str) -> Option<String> {
    pki(name).ok()
}

fn tls_of(
    (authorities, certificate): (Option<String>, Option<String>),
    key: Option<String>,
) -> TlsOptions {
    TlsOptions {
        authorities,
        certificate,
        key,
    }
}

fn refusal_of(tls: &TlsOptions) -> String {
    read_tls(tls).unwrap_err().message().to_owned()
}

// spec 15.39
#[test]
fn refuses_as_it_is_built_a_certificate_without_its_key_or_a_key_without_its_certificate_a_key_of_another_an_encrypted_one_and_a_certificate_or_authorities_that_read_as_no_certificate()
 {
    let key = pki("client.key").unwrap();
    // * a key under the label of one encrypted (RFC 5958 §3), which no side decrypts
    let encrypted = key.replace("PRIVATE KEY", "ENCRYPTED PRIVATE KEY");
    let no_block = Some("no PEM here".to_owned());
    let cases = [
        (
            tls_of((None, of("client-chain.pem")), None),
            "a TLS client certificate is given with its key, and a key with its certificate",
        ),
        (
            tls_of((None, None), of("client.key")),
            "a TLS client certificate is given with its key, and a key with its certificate",
        ),
        (
            tls_of((None, of("client-chain.pem")), of("stranger-client.key")),
            "the key is not the certificate's",
        ),
        (
            tls_of((None, of("client-chain.pem")), Some(encrypted)),
            "key reads as no key",
        ),
        (
            tls_of((None, of("client-chain.pem")), of("client.pem")),
            "key reads as no key",
        ),
        (
            tls_of((None, no_block.clone()), of("client.key")),
            "certificate reads as no certificate",
        ),
        (
            tls_of((None, of("client.key")), of("client.key")),
            "certificate reads as no certificate",
        ),
        (
            tls_of((no_block, None), None),
            "authorities reads as no certificate",
        ),
        (
            tls_of((of("client.key"), None), None),
            "authorities reads as no certificate",
        ),
        // * the pair is checked first, in one order on every side
        (
            tls_of((Some(String::new()), of("client-chain.pem")), None),
            "a TLS client certificate is given with its key, and a key with its certificate",
        ),
    ];

    for (tls, refusal) in &cases {
        assert_eq!(refusal_of(tls), *refusal, "{tls:?}");
    }

    // what reads: the authorities alone, the certificate with its key alone, and all three
    for tls in [
        tls_of((of("root.pem"), None), None),
        tls_of((None, of("client-chain.pem")), of("client.key")),
        tls_of((of("root.pem"), of("client.pem")), of("client.key")),
    ] {
        let read = read_tls(&tls);

        assert!(read.is_ok(), "{tls:?}: {read:?}");
    }

    // one given no member is none, beside a client_config among it
    let config = crate::testing::tls::client_config().unwrap();

    assert!(matches!(
        client_tls_of(Some(&config), &TlsOptions::default()),
        Ok(ClientTls::Given(_))
    ));
    assert!(matches!(
        client_tls_of(None, &TlsOptions::default()),
        Ok(ClientTls::Read(read)) if read.certified.is_none()
    ));
}

#[test]
fn writes_its_key_as_redacted_where_it_is_printed() {
    let key = pki("client.key").unwrap();
    let tls = tls_of((None, of("client-chain.pem")), Some(key.clone()));
    let written = format!("{tls:?}");

    assert!(written.contains("key: <redacted>"), "{written}");
    assert!(!written.contains(key.trim()), "{written}");
    assert!(
        format!("{:?}", TlsOptions::default()).contains("key: None"),
        "none when none"
    );
    // * nor what it read
    assert!(
        !format!("{:?}", read_tls(&tls).unwrap()).contains(key.trim()),
        "read"
    );
}

#[test]
fn client_tls_diagnostics_name_its_source_without_the_certificate_or_key() {
    assert_eq!(
        format!("{:?}", ClientTls::default()),
        "Read(ReadTls { has_authorities: false, has_certificate: false })"
    );
    let config = crate::testing::tls::client_config().expect("a client config");
    assert_eq!(format!("{:?}", ClientTls::Given(config)), "Given");
}

#[test]
fn refuses_tls_certificates_with_unreadable_pem_or_der() {
    for contents in ["not-base64!", "nope", "AAAA"] {
        let pem = format!("-----BEGIN CERTIFICATE-----\n{contents}\n-----END CERTIFICATE-----\n");
        assert_eq!(
            refusal_of(&tls_of((Some(pem.clone()), None), None)),
            "authorities reads as no certificate"
        );
        assert_eq!(
            refusal_of(&tls_of((None, Some(pem)), of("client.key"))),
            "certificate reads as no certificate"
        );
    }
}

#[test]
fn refuses_a_server_name_from_its_common_name_or_a_wildcard_inside_a_label() {
    let read = read_tls(&TlsOptions {
        authorities: of("root.pem"),
        ..TlsOptions::default()
    })
    .expect("the test authority");
    let verifier = rustls::client::WebPkiServerVerifier::builder_with_provider(
        read.authorities.expect("the test root"),
        provider(),
    )
    .build()
    .expect("its verifier");
    let name = ServerName::try_from("ada.example.test").expect("a DNS name");
    let at =
        rustls::pki_types::UnixTime::since_unix_epoch(core::time::Duration::from_hours(500_000));
    for pem in [
        "-----BEGIN CERTIFICATE-----
MIIBmzCCAUGgAwIBAgIEALjL0TAKBggqhkjOPQQDAjAZMRcwFQYDVQQDDA5CZWFk
IHRlc3Qgcm9vdDAeFw0yNjEyMTQxMDA0MDFaFw0zNjEyMTExMDA0MDFaMBsxGTAX
BgNVBAMMEGFkYS5leGFtcGxlLnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC
AATp8IUW/H8Yxu9aQ/RQdjtKBCFrIx2HlYGWwMwscTKAtWnFUpm/lx6po2OB+eNK
OIMHU/dl+2VPsrs/KbvPRe9To3UwczAMBgNVHRMBAf8EAjAAMA4GA1UdDwEB/wQE
AwIHgDATBgNVHSUEDDAKBggrBgEFBQcDATAdBgNVHQ4EFgQUl+g00YrLBfMD1IxY
QVDLZB12VVIwHwYDVR0jBBgwFoAU1zmCHBlwVbJLEflsf44Gb4V1WP0wCgYIKoZI
zj0EAwIDSAAwRQIgIpJL6vBRFX6RJmGEnFAnBlIFDRFzNOTr9I0f2HWdzRoCIQDX
arGIO7cP9LNke8HNQMXUqMWl80YEy2h8infWeRi1LA==
-----END CERTIFICATE-----",
        "-----BEGIN CERTIFICATE-----
MIIBwDCCAWWgAwIBAgIEALjL0jAKBggqhkjOPQQDAjAZMRcwFQYDVQQDDA5CZWFk
IHRlc3Qgcm9vdDAeFw0yNjEyMTQxMDA4MTJaFw0zNjEyMTExMDA4MTJaMCExHzAd
BgNVBAMMFnVucmVsYXRlZC5leGFtcGxlLnRlc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAATp8IUW/H8Yxu9aQ/RQdjtKBCFrIx2HlYGWwMwscTKAtWnFUpm/lx6p
o2OB+eNKOIMHU/dl+2VPsrs/KbvPRe9To4GSMIGPMAwGA1UdEwEB/wQCMAAwDgYD
VR0PAQH/BAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMBoGA1UdEQQTMBGCD2Eq
LmV4YW1wbGUudGVzdDAdBgNVHQ4EFgQUl+g00YrLBfMD1IxYQVDLZB12VVIwHwYD
VR0jBBgwFoAU1zmCHBlwVbJLEflsf44Gb4V1WP0wCgYIKoZIzj0EAwIDSQAwRgIh
AIlc8TstdqeJehGqr76Ul79e6+211ZX64lBNZ5lOAN97AiEA3UHkisTqoCQCOdR0
eOg1Q62YKE2ryVG1aE6CEx/i7ts=
-----END CERTIFICATE-----",
    ] {
        let certificate = CertificateDer::from_pem_slice(pem.as_bytes()).expect("a certificate");
        let refusal = verifier
            .verify_server_cert(&certificate, &[], &name, &[], at)
            .expect_err("the name is refused");
        assert!(
            refusal.to_string().contains("not valid for name"),
            "{refusal}"
        );
    }
}

// RFC 6066 §3: a name of 253 octets and a final dot, which rustls names only bare
#[test]
fn names_a_host_with_a_final_dot_by_its_bare_name_and_refuses_one_rustls_cannot_name() {
    let bare = format!(
        "{}localhost",
        core::iter::repeat_n("a.", 122).collect::<String>()
    );

    assert_eq!(
        server_name_of(&format!("{bare}.")).expect("a name"),
        ServerName::try_from(bare).expect("the bare name"),
        "named bare"
    );
    assert_eq!(
        server_name_of("a..localhost")
            .expect_err("an empty label")
            .kind(),
        std::io::ErrorKind::InvalidInput,
        "refused"
    );
}
