//! A router's dispose and its end: what its transport tells once it is disposed reaches nothing of
//! it, as both other sides stop listening within their dispose; a call made before it goes, and one
//! made after it fails unsent; and a router nobody holds, its transport gone, ends with its owner,
//! as the other sides collect one nothing references.

use core::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};

use bytes::Bytes;

use super::server::{Served, first, request_of};
use crate::constants::ProcedureKind;
use crate::envelope::{Envelope, RequestHeader};
use crate::errors::ResolverError;
use crate::identity::Procedure;
use crate::managers::service::{
    RequestResolverDependencies, Response, ServiceManager, ServiceManagerOptions, ServiceRouter,
};
use crate::payloads::RawCodec;
use crate::router::core::RequestResolverProps;
use crate::router::server::RouterServerOptions;
use crate::router::types::{BoxFuture, RouterAnswer, RouterError, TransportMessage};
use crate::testing::pair::echo;
use crate::testing::patience;
use crate::transport::RouterClientTransport;

// a counter of the times a resolver ran
fn counting() -> (
    Arc<AtomicUsize>,
    crate::managers::service::ResolverCallback<RawCodec, RawCodec>,
) {
    let resolved = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&resolved);

    (
        resolved,
        Arc::new(move |_request, response: Response<RawCodec>| {
            counted.fetch_add(1, Ordering::SeqCst);
            response.answer(Bytes::from_static(b"ok"))
        }),
    )
}

// decision 0044, spec 9.0: the dispose marks the router at once and lets go in a later turn; what
// its transport tells in between is dropped, as the other sides unlisten within their dispose
#[tokio::test]
async fn a_request_its_transport_tells_once_its_router_is_disposed_reaches_no_resolver() {
    let served = Served::new(&RouterServerOptions::default());
    let (resolved, callback) = counting();

    served
        .services
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(RawCodec, RawCodec),
        )
        .expect("echo resolved")
        .on(callback)
        .expect("echo registered");
    served.transport.open(&first(), true);
    served.settle().await;

    // * disposed at once; the request told before the dispose's turn lets its transport go
    let disposed = served.router.dispose();

    served
        .transport
        .deliver(&request_of((1, &echo(), "hi")), &first());
    served.settle().await;
    disposed.await;

    assert_eq!(resolved.load(Ordering::SeqCst), 0, "no resolver ran");
    assert!(served.sent_since().is_empty(), "nothing answered");
    assert!(served.reported().is_empty(), "nothing reported");
}

// the client's side alike: a command of its server's, told once it is disposed
#[tokio::test]
async fn a_command_its_transport_tells_once_its_router_is_disposed_reaches_no_resolver() {
    let scripted = super::Scripted::new();
    let services = ServiceManager::new(
        ServiceRouter::Client(scripted.router.clone()),
        &ServiceManagerOptions::default(),
    )
    .expect("a manager built");
    let (resolved, callback) = counting();
    let command = Procedure {
        procedure_id: 9,
        procedure_name: "clock".to_owned(),
        procedure_kind: Some(ProcedureKind::Command),
        ..echo()
    };

    services
        .get_command_resolver(
            &command,
            RequestResolverDependencies::new(RawCodec, RawCodec),
        )
        .expect("clock resolved")
        .on(callback)
        .expect("clock registered");
    scripted.settle().await;

    let disposed = scripted.router.dispose();

    scripted.transport.deliver(&Envelope::Request {
        header: RequestHeader {
            procedure_id: 9,
            ..super::request_header_of(2)
        },
        payload: Bytes::new(),
    });
    scripted.settle().await;
    disposed.await;

    assert_eq!(resolved.load(Ordering::SeqCst), 0, "no resolver ran");
    assert!(
        scripted.transport.envelopes().is_empty(),
        "nothing answered"
    );
}

// spec 9.1; decision 0045: a dispose takes effect in two steps, its handle's mark at once and its
// state's by its job, behind what came before it; each failure says which side of it its call was
#[tokio::test]
async fn a_call_made_before_its_router_s_dispose_goes_and_one_made_after_it_fails_unsent() {
    let scripted = super::Scripted::new();

    scripted.settle().await;

    let request = || super::request_of((None, super::TIMEOUT));
    let before = scripted
        .router
        .request(Bytes::from_static(b"before"), request())
        .expect("a call made before");
    let disposed = scripted.router.dispose();
    let after = scripted
        .router
        .request(Bytes::from_static(b"after"), request())
        .expect("a call made after");

    scripted.settle().await;
    disposed.await;

    let sent: Vec<Bytes> = scripted
        .transport
        .envelopes()
        .into_iter()
        .filter_map(|envelope| match envelope {
            Envelope::Request { payload, .. } => Some(payload),
            Envelope::Result { .. }
            | Envelope::Failure { .. }
            | Envelope::Notification { .. }
            | Envelope::Chunk { .. }
            | Envelope::Credit { .. }
            | Envelope::Cancel { .. } => None,
        })
        .collect();

    assert_eq!(
        sent,
        [Bytes::from_static(b"before")],
        "the call made before went"
    );
    assert_eq!(
        super::answered(before)
            .await
            .err()
            .map(|error| error.to_string()),
        Some("the router was disposed before the answer".to_owned()),
        "it went, and the dispose's job rejected it as it waited"
    );
    assert_eq!(
        super::answered(after)
            .await
            .err()
            .map(|error| error.to_string()),
        Some("the router was disposed".to_owned()),
        "the call made after failed unsent, saying so"
    );
}

// waits, a while at most, for `weak` to be let go
async fn let_go<T: ?Sized + Send + Sync>(weak: &Weak<T>) -> bool {
    for _ in 0..1_000 {
        if weak.strong_count() == 0 {
            return true;
        }

        crate::testing::yield_now().await;
    }

    weak.strong_count() == 0
}

// what a router's owner holds, seen let go once its owner ended
struct Held;

#[tokio::test]
async fn retains_a_router_never_disposed_and_the_resolver_its_service_manager_registers() {
    let (kept, transport) = {
        let scripted = super::Scripted::new();
        let held = Arc::new(Held);
        let kept = Arc::downgrade(&held);
        let manager = ServiceManager::new(
            ServiceRouter::Client(scripted.router.clone()),
            &ServiceManagerOptions::default(),
        )
        .expect("a manager");
        let command = Procedure {
            procedure_id: 9,
            procedure_name: "clock".to_owned(),
            procedure_kind: Some(ProcedureKind::Command),
            ..echo()
        };
        manager
            .get_command_resolver(
                &command,
                RequestResolverDependencies::new(RawCodec, RawCodec),
            )
            .expect("a command resolver")
            .on(Arc::new(move |_request, response: Response<RawCodec>| {
                drop(Arc::clone(&held));
                response.answer(Bytes::new())
            }))
            .expect("registered");
        scripted.settle().await;
        (kept, Arc::downgrade(&scripted.transport))
    };

    assert!(
        !let_go(&kept).await,
        "the registered resolver retains its owner"
    );
    assert!(
        transport.strong_count() > 0,
        "the cycle retains its transport"
    );
}

// decision 0044: the owner lives while its application holds a handle or its transport holds it;
// neither, it ends, its state let go, as the other sides collect a router nothing references
#[tokio::test]
async fn a_router_never_disposed_ends_once_its_application_and_its_transport_let_it_go() {
    for is_client in [false, true] {
        let held = Arc::new(Held);
        let kept = Arc::downgrade(&held);
        let transport: Weak<dyn core::any::Any + Send + Sync> = if is_client {
            let scripted = super::Scripted::new();
            let transport = Arc::downgrade(&scripted.transport);

            scripted.router.on_error(Arc::new(move |_error| {
                drop(Arc::clone(&held));
            }));

            transport
        } else {
            let served = Served::new(&RouterServerOptions::default());
            let transport = Arc::downgrade(&served.transport);

            served.router.on_error(Arc::new(move |_error, _handle| {
                drop(Arc::clone(&held));
            }));
            served.transport.open(&first(), true);
            served.settle().await;

            transport
        };

        assert!(
            let_go(&transport).await,
            "its transport let go, client {is_client}"
        );
        assert!(
            let_go(&kept).await,
            "its owner ended, what its state held let go with it, client {is_client}"
        );
    }
}

// decision 0044: its transport holds it while the application holds none of it
#[tokio::test]
async fn a_router_its_transport_holds_answers_still_once_its_application_let_go_of_it() {
    let resolved = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&resolved);
    let served = super::resolving(Arc::new(move |props: RequestResolverProps| {
        counted.fetch_add(1, Ordering::SeqCst);

        Box::pin(async move {
            props
                .answerer
                .respond(RouterAnswer::Result(Bytes::from_static(b"ok")))
                .await
                .map_err(ResolverError::other)
        })
    }));
    let Served {
        clock, transport, ..
    } = served;

    // * nothing of the application holds its router; its transport does
    clock.settle().await;
    transport.deliver(&request_of((1, &echo(), "hi")), &first());
    clock.settle().await;

    assert_eq!(resolved.load(Ordering::SeqCst), 1, "its resolver ran");
    assert_eq!(transport.take().len(), 1, "answered");
}

// decision 0044, as above, over the in-memory transport: a connection held, then closed, nothing
// disposed
#[tokio::test]
async fn routers_never_disposed_over_the_in_memory_transport_end_once_nothing_holds_them() {
    let clock = crate::testing::SteppingClock::new(super::january_first());
    let shared: crate::clock::SharedClock = Arc::<crate::testing::SteppingClock>::clone(&clock);
    let (server_held, client_held) = (Arc::new(Held), Arc::new(Held));
    let kept = (Arc::downgrade(&server_held), Arc::downgrade(&client_held));

    {
        let memory = crate::memory::MemoryTransportServer::new(
            &crate::memory::MemoryTransportServerOptions {
                clock: Some(Arc::clone(&shared)),
                runtime: None,
                procedures: None,
            },
        )
        .expect("a server transport");
        let server = crate::router::server::RouterServer::new(
            Arc::new(memory.clone()),
            &RouterServerOptions::default(),
        )
        .expect("a server's router");

        memory.start().await.expect("started");

        let transport = crate::memory::MemoryTransportClient::new(
            &crate::memory::MemoryTransportClientOptions {
                clock: Some(Arc::clone(&shared)),
            },
        )
        .expect("a client transport");
        let client = crate::router::client::RouterClient::new(
            Arc::new(transport.clone()),
            &crate::router::client::RouterClientOptions::default(),
        )
        .expect("a client's router");

        server.on_error(Arc::new(move |_error, _handle| {
            drop(Arc::clone(&server_held));
        }));
        client.on_error(Arc::new(move |_error| {
            drop(Arc::clone(&client_held));
        }));

        let connecting = transport.connect(
            &crate::memory::MemoryTransportClientConnectOptions::new(memory.clone()),
        );

        clock.settle().await;
        connecting.await.expect("connected");
        drop(
            transport
                .disconnect(&crate::transport::TransportClientDisconnectOptions::default())
                .expect("closed"),
        );
        clock.settle().await;
    }

    clock.settle().await;

    assert!(let_go(&kept.0).await, "the server's owner ended");
    assert!(let_go(&kept.1).await, "the client's owner ended");
}

// what was sent as a call was made within a telling, and the dispose made after it
type Made = (usize, BoxFuture<()>);

// the payloads of the requests `scripted`'s transport heard, in order
fn requests_heard(scripted: &super::Scripted) -> Vec<Bytes> {
    scripted
        .transport
        .envelopes()
        .into_iter()
        .filter_map(|envelope| match envelope {
            Envelope::Request { payload, .. } => Some(payload),
            Envelope::Result { .. }
            | Envelope::Failure { .. }
            | Envelope::Notification { .. }
            | Envelope::Chunk { .. }
            | Envelope::Credit { .. }
            | Envelope::Cancel { .. } => None,
        })
        .collect()
}

// spec 9.1: its future settles once its job ran, behind a call made before it, outside a telling
// and within one, where both wait for a later turn
#[tokio::test]
async fn an_awaited_dispose_settles_once_a_call_made_before_it_went() {
    let request = || super::request_of((None, super::TIMEOUT));

    // outside a telling
    let scripted = super::Scripted::new();

    scripted.settle().await;

    let before = scripted
        .router
        .request(Bytes::from_static(b"outside"), request())
        .expect("a call made before");

    patience(super::PATIENCE, scripted.router.dispose())
        .await
        .expect("disposed in time");
    assert_eq!(
        requests_heard(&scripted),
        [Bytes::from_static(b"outside")],
        "heard by the time the dispose settled"
    );
    drop(before);

    // within a telling: its router's error listener, told of bytes that are no envelope
    let scripted = super::Scripted::new();
    // what was sent as the call was made, and the dispose made after it
    let made: Arc<Mutex<Vec<Made>>> = Arc::default();
    let making = Arc::clone(&made);
    let router = scripted.router.clone();
    let transport = Arc::clone(&scripted.transport);

    scripted.settle().await;
    scripted
        .router
        .on_error(Arc::new(move |_error: &RouterError| {
            let mut made = making.lock().expect("its lock");

            if made.is_empty() {
                drop(router.request(Bytes::from_static(b"within"), request()));
                made.push((transport.sent().len(), router.dispose()));
            }
        }));
    scripted.transport.deliver_message(&TransportMessage {
        data: Bytes::from_static(&[0xff, 0xff, 0xff]),
        ..TransportMessage::default()
    });

    // * told in a later turn of its router's: waited for until it was
    let (sent_within, disposing) = patience(super::PATIENCE, async {
        loop {
            let popped = made.lock().expect("its lock").pop();

            if let Some(made) = popped {
                break made;
            }

            crate::testing::yield_now().await;
        }
    })
    .await
    .expect("made within the telling, in time");

    assert_eq!(sent_within, 0, "nothing sent within the telling");
    patience(super::PATIENCE, disposing)
        .await
        .expect("disposed in time");
    assert_eq!(
        requests_heard(&scripted),
        [Bytes::from_static(b"within")],
        "heard by the time the dispose settled"
    );
}
