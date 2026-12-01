//! Native diagnostics and operations at a client router's disposed boundary.
use super::*;
use crate::testing::{SteppingClock, scripted::ScriptedClient};
use bytes::Bytes;
use std::sync::{Arc, Mutex};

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
    router.dispose().await;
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
    router.dispose().await;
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
    disposed.await;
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
    disposed.await;
    router.settle().await;
    assert!(!transport.is_paused());
    assert_eq!(transport.pauses(), [true, false]);
    assert_eq!(transport.held(), 0);
}
