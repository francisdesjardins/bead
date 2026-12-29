//! An adapter an application writes for a broker, over the crate's public surface alone: what its
//! broker refuses fails with `BrokerError::denied_by`, its cause the application's own error (spec
//! 15.21, 15.24).

use core::error::Error;
use core::sync::atomic::{AtomicUsize, Ordering};
use core::time::Duration;
use std::io;
use std::sync::{Arc, Mutex, PoisonError};

use bead::testing::{patience, rest};
use bead::{
    BoxFuture, BrokerAdapter, BrokerCapabilities, BrokerDelivery, BrokerError, BrokerListener,
    BrokerParticipant, BrokerParticipantOptions, BrokerPublication, BrokerPublished, BrokerStart,
    BrokerSubscription, BrokerTransportServerOptions, ConnectionHandle, MemoryBroker,
    MemoryBrokerAdapter, MemoryBrokerAdapterOptions, MemoryBrokerOptions, RouterError,
    ServerListener, ServerTransport,
};

// how long it waits for what it expects
const PATIENCE: Duration = Duration::from_secs(10);

// an application's adapter, its broker's in-memory one: at each link but the first, that broker
// refuses every name but `interop`, by one end
#[derive(Debug)]
struct Outside {
    inner: MemoryBrokerAdapter,
    links: AtomicUsize,
    end: Arc<io::Error>,
}

impl BrokerAdapter for Outside {
    fn transport_type(&self) -> &str {
        self.inner.transport_type()
    }

    fn id(&self) -> &str {
        self.inner.id()
    }

    fn capabilities(&self) -> BrokerCapabilities {
        self.inner.capabilities()
    }

    fn delivery(&self) -> BrokerDelivery {
        self.inner.delivery()
    }

    fn is_secure(&self) -> bool {
        self.inner.is_secure()
    }

    fn receive_bound(&self, topic: &[String]) -> u64 {
        self.inner.receive_bound(topic)
    }

    fn maximum_payload_bytes(&self, topic: &[String]) -> u64 {
        self.inner.maximum_payload_bytes(topic)
    }

    fn listen(&self, listener: Arc<dyn BrokerListener>) {
        self.inner.listen(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn BrokerListener>) {
        self.inner.unlisten(listener);
    }

    fn start(&self, options: BrokerStart) -> BoxFuture<Result<(), BrokerError>> {
        self.links.fetch_add(1, Ordering::SeqCst);
        self.inner.start(options)
    }

    fn subscribe(
        &self,
        topic: &[String],
        options: BrokerSubscription,
    ) -> BoxFuture<Result<(), BrokerError>> {
        let is_name = topic.get(1).is_some_and(|segment| segment == "s");
        let is_permitted = topic.last().is_some_and(|name| name == "interop");

        if self.links.load(Ordering::SeqCst) > 1 && is_name && !is_permitted {
            let end = Arc::<io::Error>::clone(&self.end);

            return Box::pin(async move { Err(BrokerError::denied_by("refused by 0x87", end)) });
        }

        self.inner.subscribe(topic, options)
    }

    fn unsubscribe(&self, topic: &[String]) -> BoxFuture<Result<(), BrokerError>> {
        self.inner.unsubscribe(topic)
    }

    fn publish(
        &self,
        publication: BrokerPublication,
    ) -> BoxFuture<Result<BrokerPublished, BrokerError>> {
        self.inner.publish(publication)
    }

    fn stop(&self) -> BoxFuture<()> {
        self.inner.stop()
    }
}

// what a server reports, and whether `end` is beneath it
struct Told {
    end: Arc<io::Error>,
    heard: Mutex<Vec<(String, bool)>>,
}

impl ServerListener for Told {
    fn on_error(&self, error: &RouterError, _connection_handle: Option<&ConnectionHandle>) {
        self.heard
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push((error.to_string(), is_beneath(error, &self.end)));
    }
}

// whether `error`, or what caused it, is `cause` itself
fn is_beneath(error: &(dyn Error + 'static), cause: &Arc<io::Error>) -> bool {
    let is_own = error
        .downcast_ref::<io::Error>()
        .is_some_and(|own| core::ptr::eq(own, Arc::as_ptr(cause)));

    is_own
        || error
            .source()
            .is_some_and(|source| is_beneath(source, cause))
}

#[tokio::test]
async fn reports_once_the_names_an_outside_adapter_s_broker_refused_by_one_cause_and_fails_a_start_by_it()
 {
    let broker = MemoryBroker::new(&MemoryBrokerOptions::default()).expect("a broker");
    let inner = broker
        .adapter(&MemoryBrokerAdapterOptions::new("ada"))
        .expect("an adapter");
    let adapter = Arc::new(Outside {
        inner,
        links: AtomicUsize::new(0),
        end: Arc::new(io::Error::other("the link ended")),
    });
    let participant = BrokerParticipant::new(
        Arc::<Outside>::clone(&adapter),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions::new([
            "interop", "admin", "audit",
        ]))
        .expect("a server");
    let told = Arc::new(Told {
        end: Arc::clone(&adapter.end),
        heard: Mutex::default(),
    });

    server.listen(Arc::<Told>::clone(&told));
    server.start().await.expect("started");
    adapter.inner.lose();

    patience(PATIENCE, async {
        while adapter.links.load(Ordering::SeqCst) < 2 || !participant.is_linked() {
            rest(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("linked anew");

    let refused = participant
        .server(&BrokerTransportServerOptions::new(["billing"]))
        .expect("a server")
        .start()
        .await
        .expect_err("its name is refused");

    participant.dispose().await;

    assert!(
        is_beneath(&refused, &adapter.end),
        "its own error beneath {refused}"
    );

    let told = told
        .heard
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();

    assert_eq!(told.len(), 1, "one refusal reported once: {told:?}");
    assert!(
        told.iter().all(|(_, is_caused)| *is_caused),
        "its own error beneath {told:?}"
    );
}
