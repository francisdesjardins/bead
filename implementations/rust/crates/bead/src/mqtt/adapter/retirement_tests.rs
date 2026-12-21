use core::time::Duration;
use std::sync::{Arc, Mutex};

use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::broker::adapter::{BrokerDown, BrokerListener};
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
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (None, None));
    let mut broker = linked_over(&adapter, &listener).await;
    let (heard, when_down) = oneshot::channel();

    adapter
        .asked((
            move |state, reply: oneshot::Sender<()>| {
                let link = state.link.as_ref().unwrap();
                let gate = link.websocket.as_ref().unwrap().closing.clone();
                state.shared.listeners.add(Arc::new(AtDown {
                    gate,
                    heard: Mutex::new(Some(heard)),
                }));
                reply.send(()).unwrap();
            },
            (),
        ))
        .await;

    broker.write(&[0x88, 2, 0x03, 0xE9]).await;
    assert!(
        patience(Duration::from_secs(5), when_down)
            .await
            .unwrap()
            .unwrap(),
        "the writer must drop queued packets by the time the listener hears down"
    );
    assert_eq!(broker.close().await, [0x03, 0xE9]);
    broker.end().await;
}
