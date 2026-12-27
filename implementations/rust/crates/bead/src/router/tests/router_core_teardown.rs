//! A closing connection with resolvers awaiting commands, their results held for credit.

use core::time::Duration;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use tokio::sync::oneshot;

use super::locked;
use super::router_core_requester::{limits, pattern};
use crate::debug::metrics::{MetricsRegistry, MetricsRegistryOptions};
use crate::envelope::Envelope;
use crate::envelope::constants::RouterSide;
use crate::failures::errors::CallError;
use crate::router::core::{self as router_core, Handler};
use crate::router::requester;
use crate::router::types::{Gauges, RouterAnswer, Signal, SignalReason};
use crate::runtime::duration::NEVER;
use crate::testing::core_port::{Peer, completed, request_of, scripted_header};
use crate::testing::pair::echo;

#[derive(Default)]
struct Heard {
    signals: Vec<Signal>,
    rejected: Vec<(bool, CallError)>,
    answered: Vec<Result<(), CallError>>,
    // The command's reply runs before aborting its resolver's signal; its awaiting application
    // resumes after that signal is aborted.
    replies: Vec<bool>,
}

fn detached(gauges: &Gauges) {
    for name in [
        "answeringCalls",
        "pendingCalls",
        "receivingTransfers",
        "sendingTransfers",
    ] {
        assert_eq!(gauges.counts.get(name), Some(&0), "{name}: {gauges:?}");
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "the teardown twin observes admission, transfer, counted close and application callbacks"
)]
async fn close_awaiting((forward, incoming): (bool, u32)) -> usize {
    let peer = Peer::new(RouterSide::Server, &limits());
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry");
    let metrics = registry.attach();
    let heard = Arc::new(Mutex::new(Heard::default()));
    let hearing = Arc::clone(&heard);
    let owner = peer.owner.clone();
    let made = metrics
        .declare_requester(&echo())
        .expect("commands counted");
    peer.owner
        .run(move |state| {
            state.core.metrics = Some(metrics.clone());
            router_core::register_resolver(
                &state.core.resolvers,
                (
                    &echo(),
                    Handler {
                        resolve: Arc::new(move |props| {
                            let owner = owner.clone();
                            let hearing = Arc::clone(&hearing);
                            let made = made.clone();
                            locked(&hearing).signals.push(props.signal.clone());
                            Box::pin(async move {
                                let (reply, outgoing) = oneshot::channel();
                                let handle = Arc::clone(&props.connection_handle);
                                let signal = props.signal.clone();
                                let replying = Arc::clone(&hearing);
                                let replied_signal = signal.clone();
                                owner
                                    .run(move |state| {
                                        let mut request = request_of(&handle);
                                        request.options.timeout = NEVER;
                                        request.options.signal =
                                            forward.then(|| signal.token().clone());
                                        request.series = Some(made);
                                        requester::request(
                                            state,
                                            (
                                                Bytes::new(),
                                                request,
                                                Box::new(move |outcome| {
                                                    locked(&replying)
                                                        .replies
                                                        .push(replied_signal.is_aborted());
                                                    reply.send(outcome).ok();
                                                }),
                                            ),
                                        );
                                    })
                                    .await
                                    .expect("the command made");
                                let answered =
                                    props.answerer.respond(RouterAnswer::Result(pattern(200)));
                                let outcome = completed(outgoing)
                                    .await
                                    .expect_err("the connection closes");
                                locked(&hearing)
                                    .rejected
                                    .push((props.signal.is_aborted(), outcome));
                                let outcome = answered.await;
                                locked(&hearing).answered.push(outcome);
                                Ok(())
                            })
                        }),
                        admit: None,
                        maximum_payload_bytes: None,
                        forwards_credentials: false,
                        notifies: false,
                    },
                    (Some(&metrics), &state.core.disposal),
                ),
            )
            .expect("echo registered");
        })
        .await
        .expect("the resolver installed");
    for index in 0..incoming {
        peer.receive((
            Envelope::Request {
                header: scripted_header(index.saturating_mul(2).saturating_add(1)),
                payload: Bytes::new(),
            },
            Arc::from("a"),
        ));
    }
    peer.settle().await;
    let before = peer
        .owner
        .run(|state| state.core.gauges())
        .await
        .expect("the owner replies")
        .expect("distinct counts");
    for name in ["answeringCalls", "pendingCalls", "sendingTransfers"] {
        assert_eq!(
            before.counts.get(name),
            Some(&u64::from(incoming)),
            "{name}"
        );
    }
    let sent_before = peer.sent().await.len();
    let reads: Arc<Mutex<Vec<Gauges>>> = Arc::default();
    let observing = Arc::clone(&reads);
    let at_return = Arc::clone(&heard);
    let readings = peer.monotonic_readings();
    peer.owner
        .run(move |state| {
            state.core.observed_reads = Some(observing);
            router_core::reject_pending(state, ("the connection closed", Some(&Arc::from("a"))));
            state.core.observed_reads = None;
            detached(&state.core.gauges().expect("distinct counts"));
            let heard = locked(&at_return);
            assert_eq!(
                heard.replies,
                vec![false; usize::try_from(incoming).expect("small count")],
                "the commands rejected before their incoming signals abort"
            );
            assert!(
                heard.signals.iter().all(Signal::is_aborted),
                "signals abort before returning"
            );
            drop(heard);
        })
        .await
        .expect("the connection closed");
    let close_readings = peer.monotonic_readings().saturating_sub(readings);
    peer.settle().await;

    // * The Core.now observer sees each incoming call's end; requester completions read their
    // captured clock directly. Both sets of calls and every transfer are out before the first
    // counted end. The port's clock counter includes both paths.
    {
        let reads = locked(&reads);
        assert_eq!(
            reads.len(),
            usize::try_from(incoming).expect("small count"),
            "each counted incoming call reads its clock as it ends"
        );
        for read in reads.iter() {
            detached(read);
        }
    }
    {
        let heard = locked(&heard);
        let count = usize::try_from(incoming).expect("small count");
        assert_eq!(heard.rejected.len(), count);
        assert_eq!(heard.answered.len(), count);
        for (aborted, error) in &heard.rejected {
            assert!(
                *aborted,
                "its signal aborted before the awaiting resolver resumes"
            );
            assert!(
                matches!(error, CallError::Disconnected(reason) if reason == "the connection closed"),
                "closed, never cancelled: {error:?}"
            );
        }
        for answer in &heard.answered {
            assert!(
                matches!(answer, Err(CallError::Disconnected(reason)) if reason == "the connection closed")
            );
        }
        for signal in &heard.signals {
            assert_eq!(
                signal.reason(),
                Some(SignalReason::Disconnected(
                    "the connection closed".to_owned()
                ))
            );
        }
    }
    peer.owner
        .run(|state| {
            router_core::reject_pending(state, ("closed again", Some(&Arc::from("a"))));
            assert!(state.reports.is_empty());
        })
        .await
        .expect("a second close");
    peer.settle().await;
    assert_eq!(
        peer.sent().await.len(),
        sent_before,
        "no answer, cancel or credit after closing"
    );
    let text = registry.exposition().text;
    for family in ["server", "client"] {
        let error = if family == "client" {
            ",error_type=\"closed\""
        } else {
            ""
        };
        let labels = format!("rpc_method=\"2/echo\"{error},rpc_status_code=\"closed\"");
        for expected in [
            format!("bead_{family}_call_handled_total{{{labels}}} {incoming}\n"),
            format!(
                "rpc_{family}_call_duration_seconds_count{{rpc_system_name=\"bead\",{labels}}} {incoming}\n"
            ),
        ] {
            assert!(text.contains(&expected), "{text}");
        }
    }
    assert!(
        !text
            .lines()
            .any(|line| line.contains("rpc_status_code=\"cancelled\"") && !line.ends_with(" 0")),
        "{text}"
    );
    assert_eq!(peer.clock.dues(), Vec::<Duration>::new());
    close_readings
}

#[tokio::test]
async fn detach_calls_before_settling_an_incoming_resolver_awaiting_an_outgoing_call_and_count_its_incoming_close_once()
 {
    assert_eq!(
        close_awaiting((false, 1)).await,
        2,
        "each counted call reads its clock as it ends"
    );
}

// debugging 9.7
#[tokio::test]
async fn detach_calls_before_settling_an_incoming_resolver_awaiting_an_outgoing_call_given_its_signal_and_fail_that_call_as_closed_never_as_a_cancel()
 {
    assert_eq!(
        close_awaiting((true, 1)).await,
        2,
        "each counted call reads its clock as it ends"
    );
}

#[tokio::test]
async fn detach_every_transfer_of_a_closing_connection_before_counting_any_of_its_calls_two_incoming_calls_each_answering_as_a_transfer()
 {
    assert_eq!(
        close_awaiting((false, 2)).await,
        4,
        "each counted call reads its clock as it ends"
    );
}

#[tokio::test]
async fn detaches_calls_before_settling_an_incoming_resolver_awaiting_an_outgoing_call_given_its_signal_and_fails_that_call_as_closed_never_as_a_cancel()
 {
    assert_eq!(
        close_awaiting((true, 1)).await,
        2,
        "each counted call reads its clock as it ends"
    );
}

#[tokio::test]
async fn detaches_every_transfer_of_a_closing_connection_before_counting_any_of_its_calls_two_incoming_calls_each_answering_as_a_transfer()
 {
    assert_eq!(
        close_awaiting((false, 2)).await,
        4,
        "each counted call reads its clock as it ends"
    );
}
