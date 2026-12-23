use std::error::Error as _;

use super::*;
use crate::testing::{is_excused, vectors};

// the port an entry gives, once no row excuses this side from it
fn port_of(name: &str, port: &serde_json::Number) -> u16 {
    port.as_u64()
        .and_then(|port| u16::try_from(port).ok())
        .unwrap_or_else(|| panic!("{name}: {port} is no u16, and no row excuses this side"))
}

// spec 13.4, 15.15
#[test]
fn the_connect_targets() {
    let entries: Vec<vectors::ConnectTargetVector> =
        vectors::of("connectTargets").expect("the connect targets");

    assert!(!entries.is_empty(), "a group of entries");

    for vector in entries
        .into_iter()
        .filter(|vector| !is_excused(vector.differs.as_deref().unwrap_or_default()))
    {
        let port = port_of(&vector.name, &vector.port);
        let target = connect_target_of(&vector.host, port);
        let bare = vector
            .read
            .strip_prefix('[')
            .and_then(|inner| inner.strip_suffix(']'))
            .unwrap_or(&vector.read);

        assert!(
            matches!(&target, Ok(target) if *target == ConnectTarget {
                host: vector.read.clone(),
                bare: bare.to_owned(),
                port,
                is_loopback: vector.loopback,
                is_localhost_name: vector.localhost_name,
            }),
            "{}: {target:?}",
            vector.name
        );
        assert_eq!(
            crate::judgement::url_host::tls_server_name_of(&vector.read),
            vector.tls_server_name.as_deref(),
            "{}: its TLS server name",
            vector.name
        );
    }
}

// spec 13.4, 15.15: a host's refusal names nothing of it, and carries no reading of it as its
// cause; a port this side cannot be given is a row's
#[test]
fn the_connect_target_refusals() {
    let entries: Vec<vectors::ConnectTargetRefusalVector> =
        vectors::of("connectTargetRefusals").expect("the connect target refusals");

    assert!(!entries.is_empty(), "a group of entries");

    for vector in entries
        .into_iter()
        .filter(|vector| !is_excused(vector.differs.as_deref().unwrap_or_default()))
    {
        assert_eq!(vector.refused, "host", "{}: a port's refusal", vector.name);

        let refused = connect_target_of(&vector.host, port_of(&vector.name, &vector.port));

        assert!(
            matches!(&refused, Err(TransportError::Connect(error)) if error.message() == NO_HOST && error.source().is_none()),
            "{}: {refused:?}",
            vector.name
        );
    }
}

// docs/support.md; RFC 5893 §2: a label with a letter written right to left opens with a letter
#[test]
fn reads_a_name_that_breaks_the_bidi_rule_off_the_loopback_as_its_platform_does() {
    for host in ["x.a\u{5be}", "0.xn--4db"] {
        let refused = connect_target_of(host, 8_080);

        assert!(
            matches!(&refused, Err(TransportError::Connect(error)) if error.message() == NO_HOST),
            "{host}: {refused:?}"
        );
    }
}
