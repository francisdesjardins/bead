use super::*;
use crate::testing::vectors;

// spec 15.40
#[test]
fn the_pathnames() {
    let entries: Vec<vectors::PathnameVector> = vectors::of("pathnames").expect("the pathnames");

    assert!(!entries.is_empty(), "a group of entries");

    for vector in entries {
        assert_eq!(
            pathname_of(&vector.pathname).as_deref(),
            Some(vector.path.as_str()),
            "{}",
            vector.name
        );
    }
}

// spec 15.26
#[test]
fn the_broker_targets() {
    let entries: Vec<vectors::BrokerTargetVector> =
        vectors::of("brokerTargets").expect("the broker targets");

    assert!(!entries.is_empty(), "a group of entries");

    for vector in entries {
        let again = format!("ws://broker.test{}", vector.target);

        assert_eq!(
            broker_target_of(&vector.url),
            vector.target,
            "{}",
            vector.name
        );
        assert_eq!(broker_target_of(&again), vector.target, "{}", vector.name);
    }
}

// spec 15.40
#[test]
fn the_pathname_refusals() {
    let entries: Vec<vectors::PathnameRefusalVector> =
        vectors::of("pathnameRefusals").expect("the pathname refusals");

    assert!(!entries.is_empty(), "a group of entries");

    for vector in entries {
        assert_eq!(pathname_of(&vector.pathname), None, "{}", vector.name);
        assert_eq!(
            pathname_refusal_of(&vector.pathname),
            format!(
                "the pathname \"{}\" writes a path that holds %00, which no Bead server takes",
                escaped_of(&vector.pathname)
            ),
            "{}",
            vector.name
        );
    }
}
