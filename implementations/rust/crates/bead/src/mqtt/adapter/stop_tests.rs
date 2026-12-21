use core::time::Duration;
use std::sync::Arc;

use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};

use super::Outgoing;
use crate::mqtt::tests::websocket::{closing_adapter_of, linked_over};
use crate::testing::{SteppingClock, patience};

#[tokio::test]
async fn ends_its_mqtt_websocket_without_a_reset_when_its_stop_times_out_after_its_disconnect_is_written()
 {
    let timeout = Duration::from_millis(500);
    let patience_limit = Duration::from_secs(5);
    let clock = Arc::new(SteppingClock::new(crate::testing::instants::new_year()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (Some(&clock), Some(timeout)));
    let mut broker = linked_over(&adapter, &listener).await;

    let (stopped, stopping) = oneshot::channel();
    // Keep the Close out of the writer while it sends the DISCONNECT on the real connection.
    let close_held = adapter
        .asked((
            |state, reply: oneshot::Sender<bool>| {
                let (hold, mut queued) = mpsc::unbounded_channel();
                let wire = core::mem::replace(&mut state.link.as_mut().unwrap().outgoing, hold);
                state.stop(stopped);
                state.link.as_mut().unwrap().outgoing = wire.clone();

                let disconnect = queued.try_recv().unwrap();
                wire.send(disconnect).ok().unwrap();
                let close_held = matches!(queued.try_recv(), Ok(Outgoing::Close(_)));
                reply.send(close_held).unwrap();
            },
            false,
        ))
        .await;
    assert!(close_held);
    assert_eq!(broker.binary().await, [0xE0, 0]);
    clock.advance(timeout).await;
    patience(patience_limit, stopping).await.unwrap().unwrap();

    let end = patience(patience_limit, broker.frame()).await.unwrap();
    assert!(
        matches!(end, Ok(None)),
        "a FIN after DISCONNECT, got {end:?}"
    );
    assert!(!adapter.is_linked());
}
