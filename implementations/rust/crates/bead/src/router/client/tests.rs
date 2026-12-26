//! Native diagnostics and operations at a client router's disposed boundary.
use super::*;
use crate::testing::acting::{
    ActingClient, BREAKS, BROKEN, Heard, ITS_OWN, RefusingClock, UNANSWERED, UNCLEARED, UNSENT,
    answer_of, asked, call_of_client, holding_one, request_of, settled, text_frame,
};
use crate::testing::{SteppingClock, scripted::ScriptedClient};
use bytes::Bytes;
use std::sync::{Arc, Mutex};

// a dispose made within another, kept for its test to wait on
type Made = Arc<Mutex<Option<BoxFuture<Result<(), RouterError>>>>>;

fn fixture() -> (Arc<SteppingClock>, Arc<ScriptedClient>, RouterClient) {
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let transport = ScriptedClient::new(shared);
    let carried: Arc<dyn RouterClientTransport> = Arc::<ScriptedClient>::clone(&transport);
    let router = RouterClient::new(carried, &RouterClientOptions::default()).expect("a router");
    (clock, transport, router)
}

#[tokio::test]
async fn router_client_diagnostics_name_its_limits_and_subscription_count_without_its_credentials()
{
    let options = RouterClientOptions {
        credential: Some(RequestCredential::Elsewhere("private bearer".to_owned())),
        ..RouterClientOptions::default()
    };
    assert_eq!(
        format!("{options:?}"),
        "RouterClientOptions { limits: None, .. }"
    );
    let (_clock, _transport, router) = fixture();
    assert_eq!(format!("{router:?}"), "RouterClient { .. }");
    router
        .shared
        .owner
        .run(|state| {
            assert_eq!(format!("{state:?}"), "ClientState { subscriptions: 0, .. }");
        })
        .await
        .expect("the state is read in its owner's turn");
    router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn removing_a_client_listener_by_its_id_is_idempotent_and_keeps_other_listeners() {
    let (_clock, _transport, router) = fixture();
    let heard = Arc::new(Mutex::new(Vec::new()));
    let first = Arc::clone(&heard);
    let listener = router.on_error(Arc::new(move |_| {
        first.lock().expect("heard").push(1);
    }));
    let second = Arc::clone(&heard);
    router.on_error(Arc::new(move |_| {
        second.lock().expect("heard").push(2);
    }));
    router.report(&RouterError::Failure(Failure::protocol(
        ProtocolCode::PROCEDURE_FAILED,
        RouterSide::Client,
    )));
    router.off(listener);
    router.off(listener);
    router.report(&RouterError::Failure(Failure::protocol(
        ProtocolCode::PROCEDURE_FAILED,
        RouterSide::Client,
    )));
    assert_eq!(*heard.lock().expect("heard"), [1, 2, 2]);
    router.dispose().await.expect("disposed");
}

#[derive(Debug)]
struct Note(Procedure);
impl NotificationLike for Note {
    fn procedure(&self) -> &Procedure {
        &self.0
    }
    fn trigger(&self, _payload: Bytes) -> Result<BoxFuture<Settled>, RouterError> {
        Ok(Box::pin(async { Vec::new() }))
    }
}

#[tokio::test]
async fn a_disposed_client_unregisters_its_notification_and_cancels_no_call() {
    let (clock, transport, router) = fixture();
    let mut procedure = crate::testing::pair::echo();
    procedure.procedure_kind = None;
    let notification: Arc<dyn NotificationLike> = Arc::new(Note(procedure));
    router
        .register_notification(Arc::clone(&notification))
        .expect("registered");
    assert!(router.has_notification(&notification));
    let disposed = router.dispose();
    router
        .unregister_notification(&notification, &UnregisterNotificationOptions::default())
        .await;
    router
        .cancel(1, None)
        .expect("a cancel after dispose")
        .await;
    assert!(!router.has_notification(&notification));
    disposed.await.expect("disposed");
    router.settle().await;
    clock.settle().await;
    assert!(
        transport.envelopes().is_empty(),
        "no envelope goes after disposal"
    );
}

#[tokio::test]
async fn disposing_a_client_router_resumes_its_paused_transport_and_never_pauses_it_again() {
    use crate::envelope::{CancelHeader, Envelope};
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let transport = ScriptedClient::new(shared);
    let carried: Arc<dyn RouterClientTransport> = Arc::<ScriptedClient>::clone(&transport);
    let router = RouterClient::new(
        carried,
        &RouterClientOptions {
            intake: Some(IntakeLimitsOptions {
                maximum_untaken_envelopes: Some(2),
                maximum_untaken_bytes: Some(1_048_576),
            }),
            ..RouterClientOptions::default()
        },
    )
    .expect("a router");
    for call_id in [2, 4] {
        transport.deliver(&Envelope::Cancel {
            header: CancelHeader { call_id },
        });
    }
    assert!(transport.is_paused());
    let disposed = router.dispose();
    transport.deliver(&Envelope::Cancel {
        header: CancelHeader { call_id: 6 },
    });
    disposed.await.expect("disposed");
    router.settle().await;
    assert!(!transport.is_paused());
    assert_eq!(transport.pauses(), [true, false]);
    assert_eq!(transport.held(), 0);

    let transport = ActingClient::new(Arc::<SteppingClock>::clone(&clock));
    let carried: Arc<dyn RouterClientTransport> = Arc::<ActingClient>::clone(&transport);
    let router = RouterClient::new(
        carried,
        &RouterClientOptions {
            intake: Some(IntakeLimitsOptions {
                maximum_untaken_envelopes: Some(1),
                maximum_untaken_bytes: Some(1_048_576),
            }),
            ..RouterClientOptions::default()
        },
    )
    .expect("a router");

    let disposing = router.clone();

    transport.pausing.does(move || drop(disposing.dispose()));
    // * disposal enters the owner's queue within pause, before this message enters it: the
    // disposal resumes the intake, while the message's later release resumes nothing
    transport.inner.deliver(&Envelope::Cancel {
        header: CancelHeader { call_id: 2 },
    });
    assert!(transport.inner.is_paused());
    router.dispose().await.expect("disposed");
    router.settle().await;
    transport.inner.deliver(&Envelope::Cancel {
        header: CancelHeader { call_id: 4 },
    });
    clock.settle().await;
    assert_eq!(transport.inner.pauses(), [true, false]);
    assert!(!transport.inner.is_paused());
    assert_eq!(transport.inner.held(), 0);
    assert_eq!(transport.inner.envelopes(), []);
}

// ── Its dispose, over a transport or a clock that panics (decisions 0044 and 0046) ─────────────

// a router over a transport that acts as its test tells it, on a clock whose cancels panic once
// told, its intake holding one envelope untaken
struct Acting {
    clock: Arc<RefusingClock>,
    transport: Arc<ActingClient>,
    router: RouterClient,
    heard: Heard,
}

impl Acting {
    fn new() -> Self {
        let clock = RefusingClock::new();
        let transport = ActingClient::new(Arc::<RefusingClock>::clone(&clock));
        let carried: Arc<dyn RouterClientTransport> = Arc::<ActingClient>::clone(&transport);
        let router = RouterClient::new(
            carried,
            &RouterClientOptions {
                intake: Some(holding_one()),
                ..RouterClientOptions::default()
            },
        )
        .expect("a router");
        let heard = Heard::of_client(&router);

        Self {
            clock,
            transport,
            router,
            heard,
        }
    }

    // its transport disposes of it as it pauses, then does `then`; the dispose made there is kept.
    // ! alone: a second one would let go again of what the first left behind
    fn dispose_as_it_pauses<F: Fn() + Send + Sync + 'static>(&self, then: F) -> Within {
        let within = Within::default();
        let kept = Arc::clone(&within);
        let router = self.router.clone();

        self.transport.pausing.does(move || {
            let disposing = router.dispose();

            kept.lock().expect("the dispose").get_or_insert(disposing);
            then();
        });

        within
    }

    async fn settle(&self) {
        self.clock.stepping.settle().await;
    }
}

// a dispose made within a pause, for its test to wait on
type Within = Arc<Mutex<Option<BoxFuture<Result<(), RouterError>>>>>;

async fn settled_within(within: &Within) -> Result<(), String> {
    let disposing = within
        .lock()
        .expect("the dispose")
        .take()
        .expect("disposed within the pause");

    settled(disposing).await
}

#[tokio::test]
async fn a_client_disposed_as_its_router_pauses_its_transport_opens_no_call_for_the_message_taken_behind()
 {
    use crate::router::core::Handler;
    use core::sync::atomic::{AtomicUsize, Ordering};

    let acting = Acting::new();
    let ran = Arc::new(AtomicUsize::new(0));
    let running = Arc::clone(&ran);

    acting
        .router
        .register_resolver((
            &Procedure {
                procedure_kind: None,
                ..asked()
            },
            Handler {
                resolve: Arc::new(move |_props| {
                    running.fetch_add(1, Ordering::SeqCst);
                    Box::pin(core::future::pending())
                }),
                admit: None,
                maximum_payload_bytes: None,
                forwards_credentials: false,
                notifies: false,
            },
        ))
        .expect("registered");

    let within = acting.dispose_as_it_pauses(|| {});

    acting.transport.inner.deliver(&request_of(2));
    assert_eq!(settled_within(&within).await, Ok(()));
    acting.settle().await;

    let gauges = acting.router.gauges().await.expect("gauges");

    assert_eq!(
        (
            gauges.counts["answeringCalls"],
            gauges.counts["outlivingResolvers"],
            ran.load(Ordering::SeqCst)
        ),
        (0, 0, 0),
        "no call opened, no resolver run"
    );

    // a text frame, whose refusal is told nowhere then
    let acting = Acting::new();
    let within = acting.dispose_as_it_pauses(|| {});

    acting.transport.inner.deliver_message(&text_frame());
    assert_eq!(settled_within(&within).await, Ok(()));
    acting.settle().await;
    assert!(acting.heard.words().is_empty(), "{:?}", acting.heard);
}

#[tokio::test]
async fn what_a_transport_throws_as_a_client_s_dispose_resumes_it_is_told_on_error_the_dispose_settling()
 {
    use crate::envelope::{CancelHeader, Envelope};

    let acting = Acting::new();
    let within = acting.dispose_as_it_pauses(|| {});

    acting.transport.resuming.panics("no resume");
    acting.transport.inner.deliver(&Envelope::Cancel {
        header: CancelHeader { call_id: 2 },
    });
    assert_eq!(settled_within(&within).await, Ok(()));
    acting.settle().await;
    assert_eq!(acting.heard.words(), ["a transport panicked: no resume"]);
}

#[tokio::test]
async fn what_a_transport_throws_as_it_is_paused_is_told_on_error_though_its_client_is_disposed_meanwhile()
 {
    let acting = Acting::new();
    let within = acting.dispose_as_it_pauses(|| panic!("no pause"));

    acting.transport.inner.deliver(&request_of(2));
    assert_eq!(settled_within(&within).await, Ok(()));
    acting.settle().await;
    assert_eq!(acting.heard.words(), ["a transport panicked: no pause"]);
}

// the clock's panic, within a turn, ends the router
#[tokio::test]
async fn a_client_whose_clock_throws_as_a_timer_is_cleared_has_each_call_settle_the_throw_told_on_error()
 {
    for ending in ["answers", "dispose"] {
        let acting = Acting::new();
        let calls: Vec<_> = (0..3).map(|_| call_of_client(&acting.router)).collect();

        acting.settle().await;
        acting.clock.refuse(true);

        if ending == "answers" {
            for envelope in acting.transport.inner.envelopes() {
                acting
                    .transport
                    .inner
                    .deliver(&answer_of(envelope.call_id()));
            }
        } else {
            assert_eq!(settled(acting.router.dispose()).await, Ok(()));
        }

        acting.settle().await;

        for call in calls {
            settled(call).await.expect_err("failed as its router ended");
        }

        assert_eq!(acting.heard.words(), [UNCLEARED], "{ending}");
        assert_eq!(acting.transport.inner.listener_count(), 0, "{ending}");
        assert_eq!(settled(acting.router.dispose()).await, Ok(()), "{ending}");
    }
}

// `error` hears nothing of what each dispose gives; the clock's cancels panicking too, it hears the
// clock alone
#[tokio::test]
async fn a_client_s_router_lets_go_of_all_it_holds_though_its_transport_throws_as_it_is_let_go_of_and_gives_the_throw()
 {
    for is_refusing in [false, true] {
        let acting = Acting::new();
        let waiting = call_of_client(&acting.router);

        acting.settle().await;
        acting.transport.unlistening.panics("its own");
        acting.clock.refuse(is_refusing);

        // * one made as the first is under way, one once it settled
        let disposed = [acting.router.dispose(), acting.router.dispose()];

        for disposing in disposed {
            assert_eq!(
                settled(disposing).await,
                Err(ITS_OWN.to_owned()),
                "refusing {is_refusing}"
            );
        }

        assert_eq!(
            settled(acting.router.dispose()).await,
            Err(ITS_OWN.to_owned())
        );
        acting.settle().await;

        let failed = settled(waiting).await;

        if is_refusing {
            failed.expect_err("failed as its router ended");
            assert_eq!(acting.heard.words(), [UNCLEARED]);
        } else {
            assert_eq!(failed, Err(UNANSWERED.to_owned()));
            assert!(acting.heard.words().is_empty(), "{:?}", acting.heard);
        }
    }
}

// decision 0044: a listener of errors that panics is dropped, its payload's own panic too
#[tokio::test]
async fn a_client_s_router_gives_its_transport_s_throw_though_a_listener_of_errors_panics_with_a_payload_that_panics_as_it_is_dropped()
 {
    let acting = Acting::new();
    let within = acting.dispose_as_it_pauses(|| {});

    acting.router.on_error(Arc::new(|_error| {
        std::panic::panic_any(crate::testing::acting::Breaking)
    }));
    // * told on `error` ahead of the listener it is taken off
    acting.transport.resuming.panics("no resume");
    acting.transport.unlistening.panics("its own");
    acting.transport.inner.deliver(&request_of(2));
    assert_eq!(settled_within(&within).await, Err(ITS_OWN.to_owned()));
    assert_eq!(
        settled(acting.router.dispose()).await,
        Err(ITS_OWN.to_owned())
    );
}

#[tokio::test]
async fn a_dispose_made_while_a_client_s_router_s_first_one_runs_gives_what_that_one_threw() {
    let acting = Acting::new();
    let within: Made = Arc::default();
    let (kept, router) = (Arc::clone(&within), acting.router.clone());

    acting.settle().await;
    acting.transport.unlistening.does(move || {
        locked(&kept).get_or_insert_with(|| router.dispose());
        panic!("its own")
    });
    assert_eq!(
        settled(acting.router.dispose()).await,
        Err(ITS_OWN.to_owned())
    );

    let made = locked(&within).take().expect("made within");

    assert_eq!(settled(made).await, Err(ITS_OWN.to_owned()));
}

// its owner over, no later job of a dispose's runs, so it lets go of its transport as it ends, over
// a clock whose cancels panic too
#[tokio::test]
async fn a_client_whose_turn_panicked_tells_it_first_and_is_let_go_of_by_its_transport() {
    for is_refusing in [false, true] {
        let acting = Acting::new();
        let waiting = call_of_client(&acting.router);

        acting.settle().await;
        acting.transport.unlistening.panics("its own");
        acting.clock.refuse(is_refusing);
        acting
            .router
            .owner()
            .offer(Box::new(|_state| panic!("{BREAKS}")));
        // * its message counted ahead of the turn that panics, its transport paused
        acting.transport.inner.deliver(&answer_of(77));
        acting.settle().await;

        assert_eq!(
            acting.transport.inner.pauses(),
            [true, false],
            "resumed, refusing {is_refusing}"
        );
        assert_eq!(
            acting.heard.words(),
            [BROKEN, ITS_OWN],
            "refusing {is_refusing}"
        );
        assert_eq!(settled(acting.router.dispose()).await, Ok(()));
        assert_eq!(
            settled(waiting).await,
            Err(if is_refusing { UNSENT } else { BROKEN }.to_owned())
        );
    }
}
