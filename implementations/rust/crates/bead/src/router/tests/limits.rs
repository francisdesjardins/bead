//! A router's limits: the rules they hold together by, each refused by its own words, and the
//! limits of a transport that carries each envelope whole.

use core::time::Duration;

use crate::router::types::{
    LIMIT_DEFAULTS, RouterLimitsOptions, limits_of, whole_envelope_limits_of,
};

// the words that open each refusal of limits that do not hold together
const HOLD: &str = "the router's limits do not hold together:";

#[test]
fn holds_the_limits_given_over_the_defaults_frozen_and_refuses_limits_that_do_not_hold_together() {
    use crate::router::types::RouterLimits;

    let given = RouterLimitsOptions {
        buffered_bytes_budget: Some(1_024),
        chunk_bytes: Some(64),
        maximum_envelope_bytes: Some(64),
        maximum_payload_bytes: Some(1_024),
        window_bytes: Some(128),
        ..RouterLimitsOptions::default()
    };
    let held = limits_of(&given).expect("the fixture's limits hold");
    assert_eq!(
        limits_of(&RouterLimitsOptions::default()),
        Ok(LIMIT_DEFAULTS)
    );
    assert_eq!(
        held,
        RouterLimits {
            buffered_bytes_budget: 1_024,
            chunk_bytes: 64,
            maximum_envelope_bytes: 64,
            maximum_payload_bytes: 1_024,
            window_bytes: 128,
            ..LIMIT_DEFAULTS
        }
    );
    // A held value is immutable through a shared reference; a caller may change its own copy.
    crate::testing::surface::Consumer::new().refuses(
        "pub fn check(held: &bead::RouterLimits) { held.window_bytes = 64; }",
        ("E0594", "cannot assign"),
    );
    assert_eq!(
        refusal_of(&RouterLimitsOptions {
            window_bytes: Some(128),
            chunk_bytes: Some(128),
            maximum_envelope_bytes: Some(128),
            ..given
        }),
        format!(
            "{HOLD} a window holds two chunks at least, so a sender waits for no credit it is owed"
        )
    );
}

fn refusal_of(limits: &RouterLimitsOptions) -> String {
    limits_of(limits).map_or_else(|error| error.to_string(), |_| String::new())
}

// spec 12.2
#[tokio::test]
async fn take_the_defaults_where_they_say_nothing_and_let_the_transfers_and_the_detail_be_none() {
    let limits = RouterLimitsOptions {
        maximum_detail_bytes: Some(0),
        maximum_transfers: Some(0),
        ..RouterLimitsOptions::default()
    };
    let held = limits_of(&limits).expect("zero transfers and detail bytes hold");
    assert_eq!(held.chunk_bytes, LIMIT_DEFAULTS.chunk_bytes);
    assert_eq!(held.maximum_detail_bytes, 0);
    assert_eq!(held.maximum_transfers, 0);
    let peer = crate::testing::core_port::Peer::new(
        crate::envelope::constants::RouterSide::Server,
        &limits,
    );
    peer.owner
        .run(|state| {
            assert_eq!(state.core.limits.chunk_bytes, LIMIT_DEFAULTS.chunk_bytes);
            assert_eq!(state.core.limits.maximum_transfers, 0);
            assert_eq!(state.core.limits.maximum_detail_bytes, 0);
            crate::router::core::dispose(state);
        })
        .await
        .expect("the router constructs and disposes");
}

// spec 12.2
#[test]
fn takes_the_edges_of_each_rule_and_0_where_0_means_none() {
    let edges = RouterLimitsOptions {
        buffered_bytes_budget: Some(LIMIT_DEFAULTS.maximum_payload_bytes),
        chunk_bytes: Some(64),
        maximum_detail_bytes: Some(0),
        maximum_envelope_bytes: Some(64),
        maximum_transfers: Some(0),
        transfer_inactivity_timeout: Some(Duration::from_millis(2_147_483_647)),
        window_bytes: Some(128),
        ..RouterLimitsOptions::default()
    };
    let held = limits_of(&edges).expect("the edges hold together");
    assert_eq!(
        held.buffered_bytes_budget,
        LIMIT_DEFAULTS.maximum_payload_bytes
    );
    assert_eq!(held.chunk_bytes, 64);
    assert_eq!(held.maximum_detail_bytes, 0);
    assert_eq!(held.maximum_envelope_bytes, 64);
    assert_eq!(held.maximum_transfers, 0);
    assert_eq!(
        held.transfer_inactivity_timeout,
        Duration::from_millis(2_147_483_647)
    );
    assert_eq!(held.window_bytes, 128);
    let shortest = limits_of(&RouterLimitsOptions {
        transfer_inactivity_timeout: Some(Duration::from_millis(1)),
        ..RouterLimitsOptions::default()
    })
    .expect("the shortest inactivity holds");
    assert_eq!(
        shortest.transfer_inactivity_timeout,
        Duration::from_millis(1)
    );
}

// spec 15.1
#[tokio::test]
async fn gives_limits_a_router_holds_together_and_refuses_a_transfer_asked_for() {
    use crate::router::server::{RouterServer, RouterServerOptions};
    use crate::testing::scripted::ScriptedServer;
    use std::sync::Arc;

    let limits = whole_envelope_limits_of(&RouterLimitsOptions {
        maximum_envelope_bytes: Some(4_096),
        ..RouterLimitsOptions::default()
    })
    .expect("whole envelope limits");
    let clock = crate::testing::SteppingClock::new(crate::testing::instants::new_year());
    let transport = ScriptedServer::new(clock);
    let router = RouterServer::new(
        Arc::<ScriptedServer>::clone(&transport),
        &RouterServerOptions {
            limits: Some(limits),
            ..RouterServerOptions::default()
        },
    )
    .expect("the router holds these limits");
    router.dispose().await.expect("disposed");
    assert_eq!(transport.listener_count(), 0);
    assert_eq!(
        whole_envelope_limits_of(&RouterLimitsOptions {
            maximum_transfers: Some(4),
            ..RouterLimitsOptions::default()
        })
        .expect_err("whole envelopes refuse transfers")
        .to_string(),
        "a transport of whole envelopes carries no transfer: maximumTransfers is 0, not 4"
    );
}

// a u64 holds no negative: a count of transfers or of a detail's bytes below 0, refused by the
// other sides by its words, is refused here by its type
// spec 12.2
fn refuses_limits_that_do_not_hold_together_each_by_its_own_rule_scenario() {
    for (limits, words) in [
        (
            RouterLimitsOptions {
                window_bytes: Some(0),
                ..RouterLimitsOptions::default()
            },
            "windowBytes is a whole number from 128 to 2147483647, not 0".to_owned(),
        ),
        (
            RouterLimitsOptions {
                chunk_bytes: Some(63),
                maximum_envelope_bytes: Some(63),
                ..RouterLimitsOptions::default()
            },
            "chunkBytes is a whole number from 64 to 1073741823, not 63".to_owned(),
        ),
        (
            RouterLimitsOptions {
                chunk_bytes: Some(63),
                ..RouterLimitsOptions::default()
            },
            "chunkBytes is a whole number from 64 to 1073741823, not 63".to_owned(),
        ),
        (
            RouterLimitsOptions {
                chunk_bytes: Some(1_024),
                maximum_envelope_bytes: Some(1_023),
                ..RouterLimitsOptions::default()
            },
            format!("{HOLD} a chunk's envelope is an envelope at most"),
        ),
        (
            RouterLimitsOptions {
                chunk_bytes: Some(2_049),
                maximum_envelope_bytes: Some(2_048),
                ..RouterLimitsOptions::default()
            },
            format!("{HOLD} a chunk's envelope is an envelope at most"),
        ),
        (
            RouterLimitsOptions {
                window_bytes: Some(2 * 1_048_576 - 1),
                ..RouterLimitsOptions::default()
            },
            format!(
                "{HOLD} a window holds two chunks at least, so a sender waits for no credit it is owed"
            ),
        ),
        (
            RouterLimitsOptions {
                buffered_bytes_budget: Some(LIMIT_DEFAULTS.maximum_payload_bytes - 1),
                ..RouterLimitsOptions::default()
            },
            format!("{HOLD} a payload fits in the budget of the transfers received"),
        ),
        (
            RouterLimitsOptions {
                maximum_payload_bytes: Some(268_435_457),
                ..RouterLimitsOptions::default()
            },
            format!("{HOLD} a payload fits in the budget of the transfers received"),
        ),
    ] {
        assert_eq!(refusal_of(&limits), words, "{limits:?}");
    }

    // the edges hold, a transfer's inactivity of a millisecond among them
    let edges = RouterLimitsOptions {
        chunk_bytes: Some(64),
        maximum_envelope_bytes: Some(64),
        maximum_payload_bytes: Some(268_435_456),
        transfer_inactivity_timeout: Some(Duration::from_millis(2_147_483_647)),
        window_bytes: Some(128),
        ..RouterLimitsOptions::default()
    };
    let without_transfers = RouterLimitsOptions {
        buffered_bytes_budget: Some(LIMIT_DEFAULTS.maximum_payload_bytes),
        maximum_detail_bytes: Some(0),
        maximum_payload_bytes: Some(LIMIT_DEFAULTS.maximum_payload_bytes),
        maximum_transfers: Some(0),
        ..edges
    };
    let shortest = RouterLimitsOptions {
        transfer_inactivity_timeout: Some(Duration::from_millis(1)),
        ..RouterLimitsOptions::default()
    };

    for limits in [edges, without_transfers, shortest] {
        assert!(limits_of(&limits).is_ok(), "{limits:?} holds");
    }
}

// a u64 holds no fraction, no negative and no NaN, and holds 2⁵³ exactly: what is left to refuse is
// 0, where a limit is above it
#[test]
fn refuse_a_limit_that_is_not_a_whole_number_or_not_above_0_where_0_means_nothing() {
    for (limits, words) in [
        (
            RouterLimitsOptions {
                window_bytes: Some(0),
                ..RouterLimitsOptions::default()
            },
            "windowBytes is a whole number from 128 to 2147483647, not 0",
        ),
        (
            RouterLimitsOptions {
                chunk_bytes: Some(0),
                ..RouterLimitsOptions::default()
            },
            "chunkBytes is a whole number from 64 to 1073741823, not 0",
        ),
        (
            RouterLimitsOptions {
                maximum_payload_bytes: Some(0),
                ..RouterLimitsOptions::default()
            },
            "maximumPayloadBytes is a whole number from 1 to 1073741823, not 0",
        ),
    ] {
        assert_eq!(refusal_of(&limits), words, "{limits:?}");
    }

    // 0 means nothing for the transfers and the detail: no transfer, and no detail sent
    assert_eq!(
        refusal_of(&RouterLimitsOptions {
            chunk_bytes: None,
            maximum_detail_bytes: Some(0),
            maximum_transfers: Some(0),
            ..RouterLimitsOptions::default()
        }),
        ""
    );
}

// a u64 holds no negative, no fraction, no NaN: 0 alone is refused by its words
// spec 9.2
#[test]
fn refuses_a_maximum_answering_calls_that_is_not_a_whole_number_above_0() {
    assert_eq!(
        refusal_of(&RouterLimitsOptions {
            maximum_answering_calls: Some(0),
            ..RouterLimitsOptions::default()
        }),
        "maximumAnsweringCalls is a whole number from 1 to 2147483647, not 0"
    );

    // a call at once holds, and the default is 64
    assert_eq!(
        limits_of(&RouterLimitsOptions {
            maximum_answering_calls: Some(1),
            ..RouterLimitsOptions::default()
        })
        .map(|limits| limits.maximum_answering_calls)
        .ok(),
        Some(1),
        "one at once"
    );
    assert_eq!(LIMIT_DEFAULTS.maximum_answering_calls, 64, "the default");
}

// spec 15.1
#[test]
fn takes_no_transfer_and_sizes_the_chunk_and_the_window_on_the_envelope_the_rest_as_given() {
    assert_eq!(
        whole_envelope_limits_of(&RouterLimitsOptions::default()).ok(),
        Some(RouterLimitsOptions {
            chunk_bytes: Some(LIMIT_DEFAULTS.maximum_envelope_bytes),
            maximum_envelope_bytes: Some(LIMIT_DEFAULTS.maximum_envelope_bytes),
            maximum_transfers: Some(0),
            window_bytes: Some(2 * LIMIT_DEFAULTS.maximum_envelope_bytes),
            ..RouterLimitsOptions::default()
        }),
        "the defaults"
    );
    assert_eq!(
        whole_envelope_limits_of(&RouterLimitsOptions {
            chunk_bytes: Some(64),
            maximum_envelope_bytes: Some(1_024),
            maximum_payload_bytes: Some(512),
            maximum_transfers: Some(0),
            ..RouterLimitsOptions::default()
        })
        .ok(),
        Some(RouterLimitsOptions {
            chunk_bytes: Some(1_024),
            maximum_envelope_bytes: Some(1_024),
            maximum_payload_bytes: Some(512),
            maximum_transfers: Some(0),
            window_bytes: Some(2_048),
            ..RouterLimitsOptions::default()
        }),
        "the rest as given"
    );
}

#[test]
fn refuses_limits_that_do_not_hold_together_each_by_its_own_rule() {
    refuses_limits_that_do_not_hold_together_each_by_its_own_rule_scenario();
}

#[test]
fn refuse_limits_that_do_not_hold_together_each_rule_by_its_own_failure() {
    refuses_limits_that_do_not_hold_together_each_by_its_own_rule_scenario();
}

// spec 12.2
#[tokio::test]
async fn refuses_a_limit_outside_its_range_as_the_router_is_built_naming_its_range_and_value() {
    use crate::envelope::constants::RouterSide;
    use crate::testing::core_port::{Peer, PeerOptions};

    for (options, words) in [
        (
            RouterLimitsOptions {
                chunk_bytes: Some(1_073_741_824),
                ..RouterLimitsOptions::default()
            },
            "chunkBytes is a whole number from 64 to 1073741823, not 1073741824",
        ),
        (
            RouterLimitsOptions {
                maximum_answering_calls: Some(0),
                ..RouterLimitsOptions::default()
            },
            "maximumAnsweringCalls is a whole number from 1 to 2147483647, not 0",
        ),
    ] {
        let refused = Peer::with_options(
            RouterSide::Server,
            &PeerOptions {
                limits: Some(options),
                ..PeerOptions::default()
            },
        );
        assert_eq!(
            refused
                .map(drop)
                .expect_err("a limit outside its range")
                .to_string(),
            words
        );
    }

    for budget in [2_147_483_648, 4_294_967_296, 9_007_199_254_740_991] {
        assert_eq!(
            limits_of(&RouterLimitsOptions {
                buffered_bytes_budget: Some(budget),
                ..RouterLimitsOptions::default()
            })
            .expect("budget holds")
            .buffered_bytes_budget,
            budget
        );
    }
}

// spec 15.11
#[test]
fn refuses_an_envelope_outside_its_range_under_its_own_name_before_it_sets_the_chunk_and_the_window()
 {
    assert_eq!(
        whole_envelope_limits_of(&RouterLimitsOptions {
            maximum_envelope_bytes: Some(1_073_741_824),
            ..RouterLimitsOptions::default()
        })
        .expect_err("envelope range")
        .to_string(),
        "maximumEnvelopeBytes is a whole number from 64 to 1073741823, not 1073741824"
    );
}

fn keys_without_audience() -> crate::credentials::Credentials {
    crate::credentials::Credentials {
        keys: vec![crate::credentials::jwt_verifier::JwtKey {
            algorithm: crate::credentials::jwt_verifier::JwtAlgorithm::Hs256,
            issuer: "https://issuer.example".to_owned(),
            jwk:
                serde_json::json!({"kty":"oct", "k":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"})
                    .as_object()
                    .expect("JWK object")
                    .clone(),
        }],
        ..crate::credentials::Credentials::default()
    }
}

#[tokio::test]
async fn judges_its_limits_the_jwt_floor_included_before_its_credentials_its_pacing_and_its_intake()
{
    use crate::router::server::{RouterServer, RouterServerOptions};
    use std::sync::Arc;
    let transport: Arc<dyn crate::transport::ServerTransport> = Arc::new(
        crate::memory::MemoryTransportServer::new(
            &crate::memory::MemoryTransportServerOptions::default(),
        )
        .expect("memory transport"),
    );

    for kind in 0..7 {
        let mut options = RouterServerOptions::default();
        if kind < 2 || kind == 3 {
            options.credentials = Some(keys_without_audience());
        }
        if kind == 0 || kind == 2 || kind == 5 {
            options.limits = Some(RouterLimitsOptions {
                maximum_answering_calls: Some(0),
                ..RouterLimitsOptions::default()
            });
        }
        if kind == 1 {
            options.limits = Some(RouterLimitsOptions {
                chunk_bytes: Some(1_023),
                maximum_envelope_bytes: Some(1_024),
                window_bytes: Some(2_046),
                ..RouterLimitsOptions::default()
            });
        }
        if kind == 2 || kind == 4 {
            options.intake = Some(crate::router::types::IntakeLimitsOptions {
                maximum_untaken_envelopes: Some(0),
                ..crate::router::types::IntakeLimitsOptions::default()
            });
        }
        if kind == 5 || kind == 6 {
            options.pacing = Some(crate::notifications::PacingLimitsOptions {
                maximum_queued_notifications: Some(0),
                ..crate::notifications::PacingLimitsOptions::default()
            });
        }
        let reason = RouterServer::new(Arc::clone(&transport), &options)
            .expect_err("options refused")
            .to_string();
        if kind == 0 || kind == 2 || kind == 5 {
            assert_eq!(
                reason,
                "maximumAnsweringCalls is a whole number from 1 to 2147483647, not 0"
            );
        }
        if kind == 1 {
            assert_eq!(
                reason,
                "the router's limits do not hold together: a side that takes or presents a JWT holds a chunk's envelope and an envelope of 1,024 bytes at least"
            );
        }
    }
}

#[tokio::test]
async fn judges_its_limits_the_jwt_floor_included_before_its_credentials_and_its_intake() {
    use crate::router::client::{RouterClient, RouterClientOptions};
    use std::sync::Arc;
    let transport: Arc<dyn crate::transport::RouterClientTransport> = Arc::new(
        crate::memory::MemoryTransportClient::new(
            &crate::memory::MemoryTransportClientOptions::default(),
        )
        .expect("memory transport"),
    );

    for kind in 0..5 {
        let mut options = RouterClientOptions::default();
        if kind < 2 || kind == 3 {
            options.credentials = Some(keys_without_audience());
        }
        if kind == 0 || kind == 2 {
            options.limits = Some(RouterLimitsOptions {
                maximum_answering_calls: Some(0),
                ..RouterLimitsOptions::default()
            });
        }
        if kind == 1 {
            options.limits = Some(RouterLimitsOptions {
                chunk_bytes: Some(1_023),
                maximum_envelope_bytes: Some(1_024),
                window_bytes: Some(2_046),
                ..RouterLimitsOptions::default()
            });
        }
        if kind == 2 || kind == 4 {
            options.intake = Some(crate::router::types::IntakeLimitsOptions {
                maximum_untaken_envelopes: Some(0),
                ..crate::router::types::IntakeLimitsOptions::default()
            });
        }
        let reason = RouterClient::new(Arc::clone(&transport), &options)
            .expect_err("options refused")
            .to_string();
        if kind == 0 || kind == 2 {
            assert_eq!(
                reason,
                "maximumAnsweringCalls is a whole number from 1 to 2147483647, not 0"
            );
        }
        if kind == 1 {
            assert_eq!(
                reason,
                "the router's limits do not hold together: a side that takes or presents a JWT holds a chunk's envelope and an envelope of 1,024 bytes at least"
            );
        }
    }
}
