//! The metrics registry's tests: a declaration refused as it is made, naming its address, its
//! names and its reason, and declaring nothing; names folded in ASCII alone; a service at a second
//! revision counted into its series; a duration held in whole microseconds; and calls counted
//! exactly as many threads make them at once.

use core::time::Duration;
use std::sync::Arc;

use serde_json::json;

use super::{MetricsRegistry, MetricsRegistryOptions};
use crate::client::ClientOptions;
use crate::envelope::payloads::JsonCodec;
use crate::server::ServerOptions;
use crate::service::identity::Procedure;
use crate::service::manager::{
    RequestDependencies, RequestOptions, RequestResolverDependencies, Response,
};
use crate::testing::pair::{Pair, PairOptions, echo};

// echo, of service 1
fn echo_of_1() -> Procedure {
    Procedure {
        service_id: 1,
        service_revision: 1,
        procedure_kind: None,
        ..echo()
    }
}

fn named((id, name): (u16, &str)) -> Procedure {
    Procedure {
        procedure_id: id,
        procedure_name: name.to_owned(),
        ..echo_of_1()
    }
}

fn registry_of(maximum_procedures: Option<usize>) -> MetricsRegistry {
    MetricsRegistry::new(&MetricsRegistryOptions { maximum_procedures }).expect("a registry")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn counts_during_the_writing_of_a_copied_exposition() {
    use core::fmt::Write as _;
    use std::sync::mpsc::{Receiver, SyncSender, sync_channel};

    struct PausedWrite {
        reached: Option<SyncSender<()>>,
        resume: Receiver<()>,
        text: String,
    }

    impl core::fmt::Write for PausedWrite {
        fn write_str(&mut self, chunk: &str) -> core::fmt::Result {
            if let Some(reached) = self.reached.take() {
                reached.send(()).expect("writing starts");
                self.resume.recv().expect("writing resumes");
            }

            self.text.push_str(chunk);
            Ok(())
        }
    }

    let registry = registry_of(None);
    let series = registry
        .attach()
        .declare_requester(&echo_of_1())
        .expect("a procedure");
    let snapshot = registry.snapshot();
    let (reached, writing) = sync_channel(1);
    let (resume, paused) = sync_channel(1);
    let exposition = crate::testing::spawn(async move {
        let mut writer = PausedWrite {
            reached: Some(reached),
            resume: paused,
            text: String::new(),
        };

        write!(writer, "{snapshot}").expect("an exposition");
        writer.text
    });

    writing
        .recv_timeout(Duration::from_secs(5))
        .expect("exposition is writing");
    let (counted, counting) = sync_channel(1);
    let count = crate::testing::spawn(async move {
        series.start();
        counted.send(()).expect("a count");
    });
    let completed = counting.recv_timeout(Duration::from_secs(5));

    resume.send(()).expect("release the writer");
    let text = exposition.await.expect("the writer settles");

    count.await.expect("the counter settles");
    assert!(completed.is_ok(), "a count settles while the writer waits");
    assert!(text.contains("bead_client_call_started_total{rpc_method=\"1/echo\"} 0\n"));
    assert!(
        registry
            .exposition()
            .text
            .contains("bead_client_call_started_total{rpc_method=\"1/echo\"} 1\n")
    );
}

#[test]
fn shares_notification_counts_across_repeated_declarations_and_keeps_another_procedure_separate() {
    let registry = registry_of(None);
    let first = registry
        .attach()
        .declare_resolver(&echo_of_1(), true)
        .expect("a resolver")
        .notifying
        .expect("a notifying series");
    let second = registry
        .attach()
        .declare_resolver(
            &Procedure {
                service_revision: 2,
                ..echo_of_1()
            },
            true,
        )
        .expect("a resolver at another revision")
        .notifying
        .expect("a notifying series");
    let other = registry
        .attach()
        .declare_resolver(&named((2, "other")), true)
        .expect("another resolver")
        .notifying
        .expect("a notifying series");
    assert!(Arc::ptr_eq(&first.state, &second.state));
    assert_eq!(first.at, second.at);
    assert_ne!(first.at, other.at);
    first.sent();
    second.sent();
    second.failed();
    other.failed();
    assert_eq!(
        registry
            .exposition()
            .text
            .lines()
            .filter(|line| line.starts_with("bead_notifications_sent_total{"))
            .collect::<Vec<_>>(),
        [
            "bead_notifications_sent_total{rpc_method=\"1/echo\"} 2",
            "bead_notifications_sent_total{rpc_method=\"1/echo\",error_type=\"error\"} 1",
            "bead_notifications_sent_total{rpc_method=\"1/other\"} 0",
            "bead_notifications_sent_total{rpc_method=\"1/other\",error_type=\"error\"} 1",
        ]
    );
}

// One series in an exposition: its started count and each end's histogram and handled count.
fn one_reading(text: &str, family_and_labels: (&str, &str)) -> (u64, u64) {
    let (family, labels) = family_and_labels;
    let count_of = |sample: &str| -> u64 { sample.parse().expect("a count") };
    let started_prefix = format!("bead_{family}_call_started_total{{{labels}}} ");
    let started = text
        .lines()
        .find_map(|line| line.strip_prefix(&started_prefix).map(count_of))
        .expect("one started count");
    let handled_prefix = format!("bead_{family}_call_handled_total{{{labels}");
    let mut handled = 0_u64;
    for sample in text
        .lines()
        .filter_map(|line| line.strip_prefix(&handled_prefix))
    {
        let (end, value) = sample.rsplit_once("} ").expect("a handled sample");
        let count = count_of(value);
        let duration = format!("{{rpc_system_name=\"bead\",{labels}{end}");
        let selected = |sample: &str| -> Vec<u64> {
            let prefix = format!("rpc_{family}_call_duration_seconds_{sample}{duration}");
            text.lines()
                .filter(|line| line.starts_with(&prefix))
                .map(|line| count_of(line.rsplit_once(' ').expect("a duration sample").1))
                .collect()
        };
        let buckets = selected("bucket");
        let histogram = selected("count");
        if count == 0 && !end.ends_with("rpc_status_code=\"OK\"") {
            let empty: [u64; 0] = [];
            assert_eq!(buckets, empty);
            assert_eq!(histogram, empty);
        } else {
            assert_eq!(histogram, [count]);
            assert_eq!(buckets.len(), 19);
            assert_eq!(buckets.last(), Some(&count));
            assert!(buckets.windows(2).all(|pair| pair[0] <= pair[1]));
        }

        handled = handled.saturating_add(count);
    }

    assert!(started >= handled);
    (started, handled)
}

#[test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test reads snapshots while four native threads update the counts"
)]
fn writes_each_series_from_one_reading_of_its_counts() {
    use super::CallEnding;
    use core::sync::atomic::{AtomicBool, Ordering};

    let registry = registry_of(None);
    let metrics = registry.attach();
    let echoing = metrics
        .declare_resolver(&echo(), false)
        .expect("echo")
        .calls;
    let failing = metrics
        .declare_resolver(
            &Procedure {
                procedure_id: 2,
                procedure_name: "fail".to_owned(),
                ..echo()
            },
            false,
        )
        .expect("fail")
        .calls;
    for series in [
        &echoing,
        &echoing,
        &echoing,
        &failing,
        metrics.other_server(),
    ] {
        series.start();
    }
    echoing.end(CallEnding::Result, 10);
    echoing.end(CallEnding::Application, 20);
    failing.end(CallEnding::Timeout, 30);
    let text = registry.exposition().text;
    for (labels, in_flight) in [
        ("rpc_method=\"2/echo\"", 1),
        ("rpc_method=\"2/fail\"", 0),
        ("rpc_method=\"_OTHER\"", 1),
    ] {
        let (started, handled) = one_reading(&text, ("server", labels));
        assert_eq!(started.saturating_sub(handled), in_flight);
    }
    assert!(
        text.find("# HELP bead_server_call_handled_total")
            < text.find("# HELP bead_server_call_started_total")
    );

    // The C# twin counts on four threads while reading 200 snapshots.
    let registry = registry_of(None);
    let calls = registry
        .attach()
        .declare_requester(&echo_of_1())
        .expect("echo");
    let running = AtomicBool::new(true);
    let ready = std::sync::Barrier::new(5);
    let labels = "rpc_method=\"1/echo\"";
    let snapshots = std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                calls.start();
                calls.end(CallEnding::Result, 0);
                ready.wait();
                let mut call = 0_u64;
                while running.load(Ordering::SeqCst) {
                    calls.start();
                    calls.end(
                        if call.is_multiple_of(2) {
                            CallEnding::Result
                        } else {
                            CallEnding::Application
                        },
                        if call.is_multiple_of(2) {
                            call % 1_000
                        } else {
                            0
                        },
                    );
                    call = call.saturating_add(1);
                }
            });
        }
        ready.wait();
        let snapshots = (0..200)
            .map(|_| registry.exposition().text)
            .collect::<Vec<_>>();
        running.store(false, Ordering::SeqCst);
        snapshots
    });
    for text in snapshots {
        one_reading(&text, ("client", labels));
    }
    let (started, handled) = one_reading(&registry.exposition().text, ("client", labels));
    assert!(started > 0);
    assert_eq!(started, handled);
}

#[test]
fn refuses_a_ceiling_that_is_not_a_whole_number_above_0_and_names_1_000_procedures_by_default() {
    assert_eq!(
        super::METRICS_REGISTRY_DEFAULTS.maximum_procedures,
        Some(1_000)
    );
    assert_eq!(
        registry_of(None).state.lock().expect("a registry").maximum,
        1_000
    );
    assert_eq!(
        MetricsRegistry::new(&MetricsRegistryOptions {
            maximum_procedures: Some(0)
        })
        .expect_err("zero refused")
        .to_string(),
        "maximumProcedures is a whole number from 1 to 2147483647, not 0"
    );
    let consumer = crate::testing::surface::Consumer::new();
    consumer.accepts(
        "pub fn check(o: &mut bead::MetricsRegistryOptions) { o.maximum_procedures = Some(1000); }",
    );
    consumer.refuses(
        "pub fn check(o: &mut bead::MetricsRegistryOptions) { o.maximum_procedures = Some(-1); }",
        ("E0600", "cannot apply unary operator"),
    );
    consumer.refuses(
        "pub fn check(o: &mut bead::MetricsRegistryOptions) { o.maximum_procedures = Some(1.5); }",
        ("E0308", "mismatched types"),
    );
    for value in ["f64::NAN", "f64::INFINITY"] {
        consumer.refuses(
            &format!("pub fn check(o: &mut bead::MetricsRegistryOptions) {{ o.maximum_procedures = Some({value}); }}"),
            ("E0308", "mismatched types"),
        );
    }
}

// spec 16.7
#[test]
fn refuses_a_declaration_as_it_is_made_in_sentences_that_name_its_address_its_names_and_its_reason_declaring_nothing()
 {
    let registry = registry_of(Some(2));
    let server = registry.attach();

    server
        .declare_resolver(&echo_of_1(), false)
        .expect("echo declared");
    server
        .declare_resolver(&named((2, "fail")), false)
        .expect("fail declared");

    let before = registry.exposition().text;
    let refusals = [
        server.declare_requester(&named((1, "other"))).map(drop),
        server
            .declare_resolver(&named((3, "echo")), false)
            .map(drop),
        server.declare_requester(&named((3, "ECHO"))).map(drop),
        server
            .declare_resolver(&named((3, "slow")), false)
            .map(drop),
    ]
    .map(|refused| refused.expect_err("refused").message().to_owned());

    assert_eq!(
        refusals,
        [
            "the metrics registry holds 1/1 as \"echo\", and is given \"other\": another name at its address",
            "the metrics registry holds \"echo\" at 1/1, and is given \"echo\" at 1/3: its name at another address",
            "the metrics registry holds \"echo\" at 1/1, and is given \"ECHO\" at 1/3: its name at another address",
            "the metrics registry's server families name 2 procedures at most, and 1/3 is one more: past the ceiling",
        ],
        "each refused, saying why"
    );
    assert_eq!(registry.exposition().text, before, "nothing declared");

    // refused, it declared nothing: its address is free for its own name, in other families
    server
        .declare_requester(&named((3, "slow")))
        .expect("slow declared");

    assert!(
        registry
            .exposition()
            .text
            .split('\n')
            .any(|line| line == "bead_client_call_started_total{rpc_method=\"1/slow\"} 0"),
        "slow among the calls the server makes"
    );
}

// spec 16.7
#[test]
fn refuses_a_name_its_service_holds_at_another_address_in_another_case_declaring_nothing() {
    let registry = registry_of(None);
    let server = registry.attach();

    server
        .declare_resolver(&named((1, "getHTTPStatus")), false)
        .expect("declared");

    assert_eq!(
        server
            .declare_requester(&named((2, "getHttpStatus")))
            .expect_err("refused")
            .message(),
        "the metrics registry holds \"getHTTPStatus\" at 1/1, and is given \"getHttpStatus\" at 1/2: its name at another address",
        "said why"
    );

    // refused, it declared nothing: the address takes another name, and another service holds the
    // name
    server
        .declare_resolver(&named((2, "fail")), false)
        .expect("fail declared");
    server
        .declare_resolver(
            &Procedure {
                service_id: 2,
                ..named((1, "getHttpStatus"))
            },
            false,
        )
        .expect("another service's");

    let text = registry.exposition().text;
    let started: Vec<&str> = text
        .split('\n')
        .filter(|line| {
            line.starts_with("bead_server_call_started_total{rpc_method=\"")
                && !line.contains("_OTHER")
        })
        .collect();

    assert_eq!(
        started,
        [
            "bead_server_call_started_total{rpc_method=\"1/getHTTPStatus\"} 0",
            "bead_server_call_started_total{rpc_method=\"1/fail\"} 0",
            "bead_server_call_started_total{rpc_method=\"2/getHttpStatus\"} 0",
        ],
        "each declared once"
    );
}

// spec 16.7
#[test]
fn folds_ascii_letters_alone_as_it_compares_names_a_name_outside_ascii_its_own_and_takes_a_name_at_its_address_exactly()
 {
    let server = registry_of(None).attach();

    for (id, name) in [
        (1, "caf\u{e9}"),
        (2, "caf\u{c9}"),
        (3, "key"),
        (4, "\u{212a}ey"),
    ] {
        server
            .declare_resolver(&named((id, name)), false)
            .expect("declared");
    }

    server
        .declare_requester(&named((1, "caf\u{e9}")))
        .expect("its name at its address");

    assert_eq!(
        server
            .declare_requester(&named((1, "CAF\u{e9}")))
            .expect_err("refused")
            .message(),
        "the metrics registry holds 1/1 as \"caf\u{e9}\", and is given \"CAF\u{e9}\": another name at its address",
        "a name at its address taken exactly"
    );
    assert_eq!(
        server
            .declare_resolver(&named((5, "KEY")), false)
            .expect_err("refused")
            .message(),
        "the metrics registry holds \"key\" at 1/3, and is given \"KEY\" at 1/5: its name at another address",
        "ASCII folded"
    );
}

// spec 16.7
#[test]
fn counts_a_service_declared_at_a_second_revision_into_its_series() {
    let registry = registry_of(None);
    let (first, second, client) = (registry.attach(), registry.attach(), registry.attach());

    // an address the registry holds, at another revision on another router, takes its series; a
    // third revision of the service, at an address of its own, a series of its own
    let echo = first
        .declare_resolver(&echo_of_1(), false)
        .expect("echo declared");
    let revised = second
        .declare_resolver(
            &Procedure {
                service_revision: 2,
                ..echo_of_1()
            },
            false,
        )
        .expect("echo at revision 2");
    let fail = client
        .declare_requester(&Procedure {
            service_revision: 3,
            ..named((2, "fail"))
        })
        .expect("fail declared");

    echo.calls.start();
    revised.calls.start();
    fail.start();

    let text = registry.exposition().text;
    let started: Vec<&str> = text
        .split('\n')
        .filter(|line| line.contains("_call_started_total{rpc_method=\"1/"))
        .collect();

    assert_eq!(
        started,
        [
            "bead_client_call_started_total{rpc_method=\"1/fail\"} 1",
            "bead_server_call_started_total{rpc_method=\"1/echo\"} 2",
        ],
        "both revisions in one series"
    );
}

// a platform's shape: a Duration counts nanoseconds, so a microsecond's fraction is its
// nanoseconds past a thousand, dropped
// debugging 11.4
#[test]
fn holds_a_duration_in_whole_microseconds_its_fraction_dropped_a_duration_s_nanoseconds_over_1_000()
{
    let registry = registry_of(None);
    let client = registry.attach();
    let series = client
        .declare_requester(&echo_of_1())
        .expect("echo declared");

    for nanoseconds in [1_999, 99_999] {
        series.start();
        series.end(
            super::CallEnding::Result,
            crate::router::core::microseconds_of(Duration::from_nanos(nanoseconds)),
        );
    }

    let text = registry.exposition().text;

    // 1 µs and 99 µs: 100 µs, 0.0001 s, in all
    assert!(
        text.split('\n')
            .any(|line| line == "rpc_client_call_duration_seconds_sum{rpc_system_name=\"bead\",rpc_method=\"1/echo\",rpc_status_code=\"OK\"} 0.0001"),
        "each held in whole microseconds: {text}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn counts_exactly_under_calls_made_at_once_from_many_threads() {
    const THREADS: usize = 8;
    const CALLS: usize = 25;

    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry");
    let options = PairOptions {
        server: Some(ServerOptions {
            metrics_registry: Some(registry.clone()),
            ..ServerOptions::default()
        }),
        client: Some(ClientOptions {
            metrics_registry: Some(registry.clone()),
            ..ClientOptions::default()
        }),
    };
    let pair = Pair::connected(crate::testing::instants::new_year(), &options)
        .await
        .expect("a pair connected");

    pair.server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(JsonCodec, JsonCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|request, response: Response<JsonCodec>| {
            response.answer(request.payload)
        }))
        .expect("echo registered");

    let asking = pair
        .client
        .services()
        .get_request(&echo(), RequestDependencies::new(JsonCodec, JsonCodec))
        .expect("echo asked");
    let threads: Vec<_> = (0..THREADS)
        .map(|thread| {
            let asking = asking.clone();

            crate::testing::spawn(async move {
                for _ in 0..CALLS {
                    asking
                        .call(json!(thread.to_string()), &RequestOptions::default())
                        .expect("echo called")
                        .await
                        .expect("echo answered");
                }
            })
        })
        .collect();

    for thread in threads {
        thread.await.expect("its calls made");
    }

    // ! the server ends a call as its answer is handed to its transport, after the client may
    // have it: let both ends settle before reading what they counted
    pair.settle().await;

    let each = THREADS * CALLS;
    let labels = "rpc_method=\"2/echo\"";
    let mut counted: Vec<String> = registry
        .exposition()
        .text
        .split('\n')
        .filter(|line| {
            line.contains("rpc_method=\"2/echo\"")
                && (line.contains("_call_duration_seconds_count{")
                    || line.contains("_call_handled_total{")
                    || line.contains("_call_started_total{"))
                && !line.ends_with(" 0")
        })
        .map(str::to_owned)
        .collect();

    counted.sort();

    assert_eq!(
        counted,
        [
            format!("bead_client_call_handled_total{{{labels},rpc_status_code=\"OK\"}} {each}"),
            format!("bead_client_call_started_total{{{labels}}} {each}"),
            format!("bead_server_call_handled_total{{{labels},rpc_status_code=\"OK\"}} {each}"),
            format!("bead_server_call_started_total{{{labels}}} {each}"),
            format!(
                "rpc_client_call_duration_seconds_count{{rpc_system_name=\"bead\",{labels},rpc_status_code=\"OK\"}} {each}"
            ),
            format!(
                "rpc_server_call_duration_seconds_count{{rpc_system_name=\"bead\",{labels},rpc_status_code=\"OK\"}} {each}"
            ),
        ],
        "every call counted at both ends"
    );
}

// Duration holds nanoseconds; the binary floating-point reading is converted at that boundary.
#[test]
fn holds_a_duration_in_whole_microseconds_its_fraction_dropped_a_reading_s_binary_fraction_losing_none()
 {
    let milliseconds = [0.0, 0.03, 0.0309, 0.3 - 0.2, 1.0, 1_000.000_4, 2.5];
    let microseconds = milliseconds.map(|reading| {
        crate::router::core::microseconds_of(
            Duration::try_from_secs_f64(reading / 1_000.0).expect("a finite duration"),
        )
    });
    assert_eq!(microseconds, [0, 30, 30, 100, 1_000, 1_000_000, 2_500]);
}

#[test]
fn refuses_a_ceiling_that_is_not_a_whole_number_above_0_and_names_1000_procedures_by_default() {
    refuses_a_ceiling_that_is_not_a_whole_number_above_0_and_names_1_000_procedures_by_default();
}

#[test]
fn metrics_diagnostics_name_series_positions_without_their_counts() {
    let registry = registry_of(None);
    let series = registry
        .attach()
        .declare_requester(&echo_of_1())
        .expect("a procedure");
    assert_eq!(format!("{registry:?}"), "MetricsRegistry { .. }");
    assert_eq!(format!("{series:?}"), "ProcedureSeries { at: 2, .. }");
}

#[test]
fn counts_a_protocol_failure_outside_a_resolvers_family_as_procedure_failed() {
    use super::CallEnding;
    use crate::envelope::constants::ProtocolCode;
    let registry = registry_of(None);
    let series = registry
        .attach()
        .declare_resolver(&echo_of_1(), false)
        .expect("a resolver")
        .calls;
    series.start();
    series.end(CallEnding::Failure(ProtocolCode::ENVELOPE_MALFORMED), 7);
    let text = registry.exposition().text;
    assert!(text.lines().any(|line| line == "bead_server_call_handled_total{rpc_method=\"1/echo\",error_type=\"PROCEDURE_FAILED\",rpc_status_code=\"PROCEDURE_FAILED\"} 1"), "{text}");
}

#[test]
fn copies_the_buckets_of_the_results_and_of_the_ends_that_counted_alone() {
    use super::{CallEnding, Layout};

    let registry = registry_of(None);
    let series = registry
        .attach()
        .declare_resolver(&echo_of_1(), false)
        .expect("a procedure")
        .calls;
    let slots = || {
        registry.snapshot().calls[series.at]
            .buckets
            .iter()
            .map(|(slot, _)| *slot)
            .collect::<Vec<_>>()
    };

    assert_eq!(slots(), [0]);
    series.start();
    series.end(CallEnding::Cancelled, 0);
    assert_eq!(
        slots(),
        [0, Layout::Answered.slot_of(CallEnding::Cancelled)]
    );
}

#[test]
fn writes_every_line_at_the_default_ceiling_each_of_its_1_000_procedures_ended_in_every_way() {
    use super::{ANSWERED_CODES, CallEnding};

    let registry = registry_of(None);
    let router = registry.attach();
    let endings = ANSWERED_CODES
        .iter()
        .copied()
        .map(CallEnding::Failure)
        .chain([
            CallEnding::Result,
            CallEnding::Application,
            CallEnding::Cancelled,
            CallEnding::Closed,
            CallEnding::Error,
        ]);

    for id in 1..=1_000 {
        let calls = router
            .declare_resolver(&named((id, &format!("echo{id}"))), false)
            .expect("a procedure")
            .calls;

        for ending in endings.clone() {
            calls.start();
            calls.end(ending, 0);
        }
    }

    let exposition = registry.exposition();
    assert_eq!(
        exposition
            .text
            .lines()
            .filter(|line| !line.starts_with('#'))
            .count(),
        419_103
    );
    assert_eq!(
        exposition.text.lines().last(),
        Some(
            "rpc_server_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"_OTHER\",rpc_status_code=\"OK\"} 0"
        )
    );
}
