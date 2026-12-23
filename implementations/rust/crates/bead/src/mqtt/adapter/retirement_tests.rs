use core::time::Duration;
use std::sync::{Arc, Mutex};

use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use super::Outgoing;
use crate::broker::adapter::{BrokerAdapter, BrokerDown, BrokerListener, BrokerPublication};
use crate::mqtt::tests::websocket::{closing_adapter_of, linked_over};
use crate::testing::patience;

struct AtDown {
    gate: CancellationToken,
    heard: Mutex<Option<oneshot::Sender<bool>>>,
}

impl BrokerListener for AtDown {
    fn on_down(&self, _down: BrokerDown) {
        let heard = self.heard.lock().unwrap().take();

        if let Some(heard) = heard {
            heard.send(self.gate.is_cancelled()).unwrap();
        }
    }
}

#[tokio::test]
async fn closes_its_mqtt_websocket_writer_gate_before_telling_its_link_is_down() {
    let limit = Duration::from_secs(5);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (None, None));
    let mut broker = linked_over(&adapter, &listener).await;
    let (hold, mut queued) = mpsc::unbounded_channel();
    let (heard, when_down) = oneshot::channel();
    let wire = adapter
        .asked((
            move |state, reply: oneshot::Sender<_>| {
                let link = state.link.as_mut().unwrap();
                let gate = link.closing.clone();
                state.shared.listeners.add(Arc::new(AtDown {
                    gate,
                    heard: Mutex::new(Some(heard)),
                }));
                let wire = core::mem::replace(&mut link.outgoing, hold);
                reply.send(Some(wire)).unwrap();
            },
            None,
        ))
        .await
        .unwrap();
    let publishing = adapter.publish(BrokerPublication::new(
        ["bead", "i", "ada"].map(str::to_owned).to_vec(),
        vec![1].into(),
    ));
    let packet = patience(limit, queued.recv()).await.unwrap().unwrap();
    assert!(matches!(&packet, Outgoing::Packet { .. }));

    broker.write(&[0x88, 2, 0x03, 0xE9]).await;
    assert!(
        patience(limit, when_down).await.unwrap().unwrap(),
        "the writer must drop queued packets by the time the listener hears down"
    );
    patience(limit, publishing).await.unwrap().unwrap_err();

    wire.send(packet).ok().unwrap();
    let close = patience(limit, queued.recv()).await.unwrap().unwrap();
    assert!(matches!(&close, Outgoing::Close(_)));
    wire.send(close).ok().unwrap();
    assert_eq!(broker.close().await, [0x03, 0xE9]);
    broker.end().await;
    let end = patience(limit, queued.recv()).await.unwrap().unwrap();
    assert!(matches!(&end, Outgoing::Shutdown));
    wire.send(end).ok().unwrap();
    assert!(matches!(
        patience(limit, broker.frame()).await,
        Ok(Ok(None))
    ));
}

#[tokio::test]
async fn loses_its_link_over_an_mqtt_websocket_while_its_answer_to_the_broker_s_close_waits_to_be_written()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (None, None));
    let mut broker = linked_over(&adapter, &listener).await;
    let (held, mut queued) = mpsc::unbounded_channel();
    let (heard, when_down) = oneshot::channel();
    let wire = adapter
        .asked((
            move |state, reply: oneshot::Sender<_>| {
                let link = state.link.as_mut().unwrap();
                let gate = link.closing.clone();
                state.shared.listeners.add(Arc::new(AtDown {
                    gate,
                    heard: Mutex::new(Some(heard)),
                }));
                let wire = core::mem::replace(&mut link.outgoing, held);
                reply.send(Some(wire)).unwrap();
            },
            None,
        ))
        .await
        .unwrap();

    broker.write(&[0x88, 2, 0x03, 0xE9]).await;
    let limit = Duration::from_secs(5);
    patience(limit, when_down).await.unwrap().unwrap();
    assert!(!adapter.is_linked());
    let answer = patience(limit, queued.recv()).await.unwrap().unwrap();
    assert!(matches!(&answer, Outgoing::Close(_)));
    patience(Duration::from_millis(250), broker.frame())
        .await
        .unwrap_err();

    wire.send(answer).ok().unwrap();
    let shutdown = queued.recv().await.unwrap();
    assert!(matches!(shutdown, Outgoing::Shutdown));
    wire.send(shutdown).ok().unwrap();
    assert_eq!(broker.close().await, [0x03, 0xE9]);
    assert!(matches!(
        patience(limit, broker.frame()).await,
        Ok(Ok(None))
    ));
    broker.end().await;
}
