//! A side supplies its core, sends and reports; every optional port method keeps its default.

use std::sync::Arc;

use bytes::Bytes;

use super::router_core_sessions::handler;
use super::{Handed, locked};
use crate::envelope::constants::{ProtocolCode, RouterSide};
use crate::envelope::{CreditHeader, Envelope, NotificationHeader, RequestHeader, ResultHeader};
use crate::failures::failure::Failure;
use crate::router::core::{self as router_core, AdmissionRefusal, Core, Side};
use crate::router::types::{
    ConnectionHandle, RouterAnswer, RouterError, RouterLimitsOptions, TransportMessage, limits_of,
};
use crate::runtime::clock::SharedClock;
use crate::runtime::owner::Owner;
use crate::testing::core_port::scripted_header;
use crate::testing::pair::echo;
use crate::testing::{SteppingClock, instants, scripted};
use crate::transport::Sent;

struct Plain {
    core: Core<Self>,
    reports: Vec<(ConnectionHandle, RouterError)>,
    sent: Vec<(ConnectionHandle, Envelope)>,
}

struct Quiet {
    core: Core<Self>,
    reports: Vec<RouterError>,
    sent: Vec<Envelope>,
}

impl Side for Quiet {
    fn core(&mut self) -> &mut Core<Self> {
        &mut self.core
    }
    fn takes_notifications(&self) -> bool {
        true
    }
    fn sends_notifications(&self) -> bool {
        true
    }
    fn is_tracing(&self) -> bool {
        true
    }
    fn is_telling_refusals(&self) -> bool {
        true
    }
    fn close(&mut self, _handle: &ConnectionHandle) {}
    fn report(&mut self, error: RouterError, _handle: &ConnectionHandle) {
        self.reports.push(error);
    }
    fn transmit(
        &mut self,
        message: TransportMessage,
        _handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        self.sent
            .push(scripted::envelope_of(&message.data, RouterSide::Client));
        Ok(Sent::Done)
    }
}

#[tokio::test]
async fn default_core_hooks_ignore_notifications_credits_traces_and_access_refusals_without_disrupting_requests()
 {
    let clock = SteppingClock::new(instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let runtime =
        crate::runtime::platform::runtime_of(None, "a quiet port's core").expect("a runtime");
    let owner = Owner::spawn((&runtime, &shared), |owner| Quiet {
        core: Core::new(
            owner,
            (
                RouterSide::Server,
                limits_of(&RouterLimitsOptions::default()).expect("default limits"),
                Arc::clone(&shared),
                None,
            ),
        ),
        reports: Vec::new(),
        sent: Vec::new(),
    });
    let handed = Handed::default();
    let seen = Arc::clone(&handed);
    owner
        .run(move |state| {
            let mut resolving = handler((&seen, &Arc::default()));
            resolving.admit = Some(Arc::new(|_| {
                Ok(Some(AdmissionRefusal::new(
                    Failure::protocol(ProtocolCode::ACCESS_DENIED, RouterSide::Server)
                        .saying("not admitted"),
                )))
            }));
            router_core::register_resolver(
                &state.core.resolvers,
                (&echo(), resolving, (None, &state.core.disposal)),
            )
            .expect("echo registered");
            for envelope in [
                Envelope::Notification {
                    header: NotificationHeader { call_id: 3 },
                    payload: Bytes::from_static(&[1]),
                },
                Envelope::Credit {
                    header: CreditHeader {
                        call_id: 5,
                        credit_end: 3,
                        paced: true,
                    },
                },
                Envelope::Request {
                    header: scripted_header(1),
                    payload: Bytes::from_static(&[1]),
                },
            ] {
                router_core::receive(
                    state,
                    (
                        TransportMessage {
                            data: scripted::bytes_of(&envelope),
                            ..TransportMessage::default()
                        },
                        &Arc::from("a"),
                    ),
                );
            }
        })
        .await
        .expect("the inputs arrive");
    clock.settle().await;
    assert!(locked(&handed).is_empty());
    owner
        .run(|state| {
            assert_eq!(state.sent.len(), 1);
            assert!(
                matches!(&state.sent[0], Envelope::Failure { header, failure }
            if header.call_id == 1 && failure.code == ProtocolCode::ACCESS_DENIED.get()
                && failure.detail == "not admitted")
            );
            assert!(state.reports.is_empty());
            router_core::dispose(state);
        })
        .await
        .expect("the refusal goes out through the default hooks");
}

impl Side for Plain {
    fn core(&mut self) -> &mut Core<Self> {
        &mut self.core
    }

    fn report(&mut self, error: RouterError, handle: &ConnectionHandle) {
        self.reports.push((Arc::clone(handle), error));
    }

    // a plain port has no connection of its own to close
    fn close(&mut self, _connection_handle: &ConnectionHandle) {}

    fn transmit(
        &mut self,
        message: TransportMessage,
        handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        self.sent.push((
            Arc::clone(handle),
            scripted::envelope_of(&message.data, self.core.side.peer()),
        ));
        Ok(Sent::Done)
    }
}

fn plain() -> (Owner<Plain>, Arc<SteppingClock>) {
    let clock = SteppingClock::new(instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let runtime =
        crate::runtime::platform::runtime_of(None, "a plain port's core").expect("a runtime");
    let owner = Owner::spawn((&runtime, &shared), |owner| Plain {
        core: Core::new(
            owner,
            (
                RouterSide::Server,
                limits_of(&RouterLimitsOptions::default()).expect("default limits"),
                Arc::clone(&shared),
                None,
            ),
        ),
        reports: Vec::new(),
        sent: Vec::new(),
    });
    (owner, clock)
}

#[tokio::test]
async fn keeps_every_default_of_a_port_that_says_nothing_but_its_side_and_how_it_sends() {
    let (owner, clock) = plain();
    let handed = Handed::default();
    let resolving = handler((&handed, &Arc::default()));
    owner
        .run(move |state| {
            router_core::register_resolver(
                &state.core.resolvers,
                (&echo(), resolving, (None, &state.core.disposal)),
            )
            .expect("echo registered");
            for envelope in [
                Envelope::Request {
                    header: RequestHeader {
                        opens_subscription: true,
                        ..scripted_header(1)
                    },
                    payload: Bytes::from_static(&[1]),
                },
                Envelope::Notification {
                    header: NotificationHeader { call_id: 3 },
                    payload: Bytes::from_static(&[1]),
                },
                Envelope::Credit {
                    header: CreditHeader {
                        call_id: 5,
                        credit_end: 3,
                        paced: true,
                    },
                },
            ] {
                router_core::receive(
                    state,
                    (
                        TransportMessage {
                            data: scripted::bytes_of(&envelope),
                            ..TransportMessage::default()
                        },
                        &Arc::from("a"),
                    ),
                );
            }
        })
        .await
        .expect("the request and notification arrive");
    clock.settle().await;
    {
        let handed = locked(&handed);
        assert_eq!(handed.len(), 1, "the default port carries both ways");
        assert_eq!(handed[0].header.call_id, 1);
        assert!(handed[0].header.opens_subscription);
        assert_eq!(handed[0].payload, Bytes::from_static(&[1]));
    }
    owner.run(|state| {
        assert_eq!(state.reports.len(), 2);
        assert!(state.reports.iter().all(|(handle, error)| matches!(error, RouterError::Failure(failure)
            if handle.as_ref() == "a" && failure.protocol_code() == Some(ProtocolCode::KIND_UNSUPPORTED))),
            "a default port takes no notification: {:?}", state.reports);
        assert!(state.reports[1].1.to_string().contains("this side sends no notification"));
        router_core::dispose(state);
    }).await.expect("the default notification policy reports its refusal");
}

pub(super) async fn assert_sessionless_answer() {
    let (owner, clock) = plain();
    let handed = Handed::default();
    let resolving = handler((&handed, &Arc::default()));
    owner
        .run(move |state| {
            router_core::register_resolver(
                &state.core.resolvers,
                (&echo(), resolving, (None, &state.core.disposal)),
            )
            .expect("echo registered");
            router_core::receive(
                state,
                (
                    TransportMessage {
                        data: scripted::bytes_of(&Envelope::Request {
                            header: scripted_header(1),
                            payload: Bytes::new(),
                        }),
                        ..TransportMessage::default()
                    },
                    &Arc::from("a"),
                ),
            );
        })
        .await
        .expect("the request arrives");
    clock.settle().await;
    let answerer = Arc::clone(&locked(&handed)[0].answerer);
    answerer
        .respond(RouterAnswer::Result(Bytes::new()))
        .await
        .expect("the bare port answers");
    clock.settle().await;
    owner
        .run(|state| {
            assert_eq!(
                state.sent,
                [(
                    Arc::from("a"),
                    Envelope::Result {
                        header: ResultHeader {
                            call_id: 1,
                            total: None,
                            credential: None
                        },
                        payload: Bytes::new()
                    }
                )]
            );
            assert!(state.reports.is_empty(), "the port reports no refusal");
            router_core::dispose(state);
        })
        .await
        .expect("the default session-token provider announces nothing");
}
