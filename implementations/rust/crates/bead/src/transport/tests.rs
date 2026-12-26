//! The transports' shared parts: what a credential beside an envelope may be, where a transport
//! stands, how a reconnection waits by default, and how a server's listeners are told within its
//! guard.

use std::sync::{Arc, Mutex, PoisonError};

use super::{
    ClientListener, Listened, Listeners, RECONNECT_DEFAULTS, ReadyState, Sent, ServerListener,
    TransportClientReconnectDelay, TransportServerRefusal, is_field_value, tell_server,
};
use crate::failures::errors::TransportError;
use crate::router::types::{BoxFuture, ConnectionHandle, RouterError, TransportMessage};
use crate::runtime::clock::SharedClock;
use crate::testing::scripted::{ScriptedClient, ScriptedServer};
use crate::transport::TransportClientDisconnectOptions;

mod reconnection;

// a scripted transport that overrides nothing it may leave: it gives the trait's required items,
// its clock among them, and keeps the trait's defaults for the rest
#[derive(Debug)]
struct Bare<T>(Arc<T>);

impl super::RouterClientTransport for Bare<ScriptedClient> {
    fn send(&self, message: TransportMessage) -> Result<Sent, RouterError> {
        self.0.send(message)
    }

    fn listen(&self, listener: Arc<dyn ClientListener>) {
        self.0.listen(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ClientListener>) {
        self.0.unlisten(listener);
    }

    fn pause(&self) {
        self.0.pause();
    }

    fn disconnect(
        &self,
        options: &TransportClientDisconnectOptions,
    ) -> Result<BoxFuture<()>, TransportError> {
        self.0.disconnect(options)
    }

    fn resume(&self) {
        self.0.resume();
    }

    fn clock(&self) -> SharedClock {
        self.0.clock()
    }

    fn ready_state(&self) -> ReadyState {
        self.0.ready_state()
    }
}

impl super::ServerTransport for Bare<ScriptedServer> {
    fn send(
        &self,
        message: TransportMessage,
        handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        self.0.send(message, handle)
    }

    fn close(&self, handle: &ConnectionHandle) -> BoxFuture<bool> {
        self.0.close(handle)
    }

    fn listen(&self, listener: Arc<dyn ServerListener>) {
        self.0.listen(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ServerListener>) {
        self.0.unlisten(listener);
    }

    fn pause(&self, handle: &ConnectionHandle) {
        self.0.pause(handle);
    }

    fn resume(&self, handle: &ConnectionHandle) {
        self.0.resume(handle);
    }

    fn clock(&self) -> SharedClock {
        self.0.clock()
    }

    fn stop(&self) -> BoxFuture<Result<(), RouterError>> {
        self.0.stop()
    }
}

#[test]
fn takes_a_field_s_value_as_a_credential_visible_ascii_spaces_and_tabs_alone_none_first_or_last() {
    for value in [
        "",
        "Interop sub=ada",
        "Bearer mF_9.B5f-4.1JqM",
        "a\tb",
        "~!",
    ] {
        assert!(is_field_value(value), "{value:?} a field's value");
    }

    for value in [
        " Bearer x",
        "x ",
        "\tx",
        "Interop\nsub=ada",
        "caf\u{e9}",
        "a\u{7f}b",
    ] {
        assert!(!is_field_value(value), "{value:?} no field's value");
    }
}

#[test]
fn names_where_it_stands_as_the_other_sides_do() {
    assert_eq!(
        [
            ReadyState::Connecting,
            ReadyState::Open,
            ReadyState::Closing,
            ReadyState::Closed,
            ReadyState::Uninitialized,
            ReadyState::Reconnecting,
        ]
        .map(|state| (state.name(), state.said())),
        [
            ("CONNECTING", "connecting"),
            ("OPEN", "open"),
            ("CLOSING", "closing"),
            ("CLOSED", "closed"),
            ("UNINITIALIZED", "uninitialized"),
            ("RECONNECTING", "reconnecting"),
        ],
        "each by its name, and in a sentence"
    );
}

#[test]
fn reconnects_five_times_a_second_apart_by_default() {
    assert_eq!(
        RECONNECT_DEFAULTS.maximum_attempts,
        Some(5),
        "its attempts by default"
    );
    assert!(
        matches!(
            RECONNECT_DEFAULTS.delay,
            Some(TransportClientReconnectDelay::Fixed(delay))
                if delay == core::time::Duration::from_secs(1)
        ),
        "its delay by default"
    );
    assert!(
        RECONNECT_DEFAULTS.signal.is_none() && RECONNECT_DEFAULTS.tap.is_none(),
        "nothing else by default"
    );
}

// a server transport's gauges are none unless it says otherwise: the trait's own, which a transport
// that counts overrides
#[test]
fn a_transport_counts_nothing_unless_it_says_so() {
    use std::collections::BTreeMap;

    use super::ServerTransport;
    use crate::router::types::Gauges;
    use crate::testing::SteppingClock;

    let counting = ScriptedServer::new(SteppingClock::new(crate::testing::instants::new_year()));
    let counted = Gauges::new(BTreeMap::from([("held", 1)]), []);
    counting.count_as(Some(counted.clone()));
    assert_eq!(counting.gauges(), Some(counted));
    assert_eq!(Bare(Arc::clone(&counting)).gauges(), None);
}

// These are the Rust traits' defaults for a transport supplied by the application.
#[test]
fn a_transport_offers_no_security_or_carried_credential_unless_it_says_so() {
    use super::{RouterClientTransport, ServerTransport};
    use crate::testing::SteppingClock;
    use crate::testing::scripted::handle_of;

    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let client = Bare(ScriptedClient::new(Arc::<SteppingClock>::clone(&clock)));
    let server = Bare(ScriptedServer::new(clock));
    let handle = handle_of(1);

    assert!(
        !client.is_secure(),
        "a custom client claims no secure leg by default"
    );
    assert!(
        !client.carries("Bearer secret"),
        "a custom client promises to carry no credential"
    );
    assert!(
        !server.is_secure(&handle),
        "a custom server claims no secure leg by default"
    );
    assert!(
        !server.carries_credential(&handle),
        "a custom server promises to carry no credential"
    );
    assert!(
        server.is_two_way(&handle),
        "a custom server carries both directions by default"
    );
    assert_eq!(
        server.transport_type(),
        None,
        "a custom server draws no type name by default"
    );
    assert!(
        !server.names_procedures(),
        "a custom server holds no procedure selection by default"
    );

    for address in [
        crate::failures::failure::ProcedureAddress {
            service_id: 1,
            procedure_id: 1,
        },
        crate::failures::failure::ProcedureAddress {
            service_id: u16::MAX,
            procedure_id: u16::MAX,
        },
    ] {
        assert!(
            server.takes_procedure(&handle, address),
            "a custom server takes any procedure by default"
        );
    }
}

// what a server's listener hears, each told as a line
struct Hearing {
    told: Arc<Mutex<Vec<String>>>,
}

impl ServerListener for Hearing {
    fn on_refusal(&self, refusal: &TransportServerRefusal) {
        self.told
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(format!("refused {} {}", refusal.status, refusal.reason));
    }

    fn on_error(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
        self.told
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(format!("error {error} on {connection_handle:?}"));
    }
}

// a listener of refusals that panics
struct Refusing;

impl ServerListener for Refusing {
    fn on_refusal(&self, _refusal: &TransportServerRefusal) {
        panic!("a refusal listener that throws");
    }
}

#[test]
fn reports_a_throw_of_a_listener_told_no_connection_with_no_handle() {
    let listeners: Listeners<dyn ServerListener> = Listeners::default();
    let told = Arc::new(Mutex::new(Vec::new()));
    let mut refusal = TransportServerRefusal::new(403, "host-refused");

    refusal.address = Some("127.0.0.1".to_owned());
    refusal.authority = Some("rebind.example:8080".to_owned());
    refusal.port = Some(50_000);
    listeners.add(Arc::new(Refusing));
    listeners.add(Arc::new(Hearing {
        told: Arc::clone(&told),
    }));

    // a refusal names no connection: its listener's panic is reported with none, and the listeners
    // after it are told all the same
    tell_server(
        &listeners,
        (
            |listener: &dyn ServerListener| listener.on_refusal(&refusal),
            None,
        ),
    );

    assert_eq!(
        *told.lock().unwrap_or_else(PoisonError::into_inner),
        [
            "error a listener panicked: a refusal listener that throws on None",
            "refused 403 host-refused",
        ],
        "the panic reported with no connection, and the refusal told after it"
    );
}

// spec 15.1: an error listener's panic is dropped, so telling an error cannot recurse.
#[test]
fn tell_error_tells_error_to_each_listener_within_a_guard_dropping_what_one_throws() {
    struct Report {
        reason: RouterError,
        connection_handle: Option<ConnectionHandle>,
    }

    struct HearingErrors {
        told: Arc<Mutex<Vec<Report>>>,
    }

    impl ServerListener for HearingErrors {
        fn on_error(&self, reason: &RouterError, connection_handle: Option<&ConnectionHandle>) {
            self.told
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(Report {
                    reason: reason.clone(),
                    connection_handle: connection_handle.cloned(),
                });
        }
    }

    struct Panicking;

    impl ServerListener for Panicking {
        fn on_error(&self, _: &RouterError, _: Option<&ConnectionHandle>) {
            panic!("an error listener that throws");
        }
    }

    let listeners: Listeners<dyn ServerListener> = Listeners::default();
    let told = Arc::new(Mutex::new(Vec::new()));
    let error: Arc<dyn std::error::Error + Send + Sync> =
        Arc::new(crate::failures::errors::ProgrammerError::new("told"));
    let reason = RouterError::Other(Arc::clone(&error));
    let handle = crate::testing::scripted::handle_of(1);
    let tell =
        |listener: &(dyn ServerListener + 'static)| listener.on_error(&reason, Some(&handle));

    // nobody listening: nothing told and nothing thrown
    listeners.each((tell, |_| {}));
    listeners.add(Arc::new(Panicking));
    listeners.add(Arc::new(HearingErrors {
        told: Arc::clone(&told),
    }));
    listeners.each((tell, |_| {}));

    let told = told.lock().unwrap_or_else(PoisonError::into_inner);

    assert_eq!(told.len(), 1, "the panic reaches nobody");
    assert_eq!(told[0].connection_handle.as_ref(), Some(&handle));
    assert!(
        matches!(&told[0].reason, RouterError::Other(heard) if Arc::ptr_eq(heard, &error)),
        "the error given reaches the listener after the one that panics"
    );
    drop(told);
}

// a client's listener that takes itself off as it hears an error, or that watches for one that did
struct Leaving {
    listeners: Arc<Listeners<dyn ClientListener>>,
    before: Option<std::sync::Weak<dyn ClientListener>>,
    is_gone: Arc<Mutex<Option<bool>>>,
}

impl ClientListener for Leaving {
    fn on_error(&self, _error: &RouterError) {
        if let Some(before) = &self.before {
            *self.is_gone.lock().unwrap_or_else(PoisonError::into_inner) =
                Some(before.upgrade().is_none());
        } else {
            let first = self.listeners.all().remove(0);

            self.listeners.remove(&first);
        }
    }
}

#[test]
fn drops_a_listener_that_left_as_it_was_told_an_event_before_the_next_hears_it() {
    type Tell = fn(&Listeners<dyn ClientListener>, &RouterError);

    let tellings: [(&str, Tell); 2] = [
        ("an event", |listeners, reason| {
            Listened::each(
                listeners,
                (
                    |listener: &(dyn ClientListener + 'static)| listener.on_error(reason),
                    |_| {},
                ),
            );
        }),
        ("an error", super::report_client),
    ];

    for (what, tell) in tellings {
        let listeners: Arc<Listeners<dyn ClientListener>> = Arc::default();
        let is_gone = Arc::new(Mutex::new(None));
        let first: Arc<dyn ClientListener> = Arc::new(Leaving {
            listeners: Arc::clone(&listeners),
            before: None,
            is_gone: Arc::clone(&is_gone),
        });
        let before = Arc::downgrade(&first);

        listeners.add(first);
        listeners.add(Arc::new(Leaving {
            listeners: Arc::clone(&listeners),
            before: Some(before),
            is_gone: Arc::clone(&is_gone),
        }));

        tell(&listeners, &super::refused_unless_open(ReadyState::Closed));

        assert_eq!(
            *is_gone.lock().unwrap_or_else(PoisonError::into_inner),
            Some(true),
            "{what}: dropped once told"
        );
    }
}

#[test]
#[expect(
    clippy::as_conversions,
    reason = "the source twin checks the six fieldless enum discriminants against WebSocket numbering"
)]
fn keeps_the_websocket_numbering_for_connecting_to_closed() {
    assert_eq!(
        [
            ReadyState::Connecting,
            ReadyState::Open,
            ReadyState::Closing,
            ReadyState::Closed,
            ReadyState::Uninitialized,
            ReadyState::Reconnecting,
        ]
        .map(|state| state as u8),
        [0, 1, 2, 3, 4, 5]
    );
}

#[test]
fn ready_state_names_reverses_it() {
    for (state, name) in [
        (ReadyState::Connecting, "CONNECTING"),
        (ReadyState::Open, "OPEN"),
        (ReadyState::Closing, "CLOSING"),
        (ReadyState::Closed, "CLOSED"),
        (ReadyState::Uninitialized, "UNINITIALIZED"),
        (ReadyState::Reconnecting, "RECONNECTING"),
    ] {
        assert_eq!(state.name(), name);
    }
}

// * every bound `spec/transports.json` gives a default, as the transports take it when told none
#[cfg(all(feature = "websocket", feature = "http"))]
#[test]
fn bounds_default_to_what_the_file_states() {
    use core::time::Duration;

    use serde_json::{Map, Value};

    let file: Map<String, Value> =
        crate::testing::files::read("transports.json").expect("spec/transports.json");
    let stated = file
        .get("defaults")
        .and_then(Value::as_object)
        .expect("its defaults");
    let milliseconds = |duration: Duration| u64::try_from(duration.as_millis()).unwrap();
    let taken: Map<String, Value> = [
        ("bodyBytesBudget", crate::BODY_BYTES_BUDGET),
        ("bodyGracePeriod", milliseconds(crate::BODY_GRACE_PERIOD)),
        (
            "connectionInactivityTimeout",
            milliseconds(crate::CONNECTION_INACTIVITY_TIMEOUT),
        ),
        ("exchangeTimeout", milliseconds(crate::EXCHANGE_TIMEOUT)),
        ("headersTimeout", milliseconds(crate::HEADERS_TIMEOUT)),
        ("heartbeat", milliseconds(crate::HEARTBEAT)),
        ("inactivityTimeout", milliseconds(crate::INACTIVITY_TIMEOUT)),
        ("maximumBodyBytes", crate::MAXIMUM_BODY_BYTES),
        ("maximumConnections", crate::MAXIMUM_CONNECTIONS),
        (
            "maximumConnectionsPerAddress",
            crate::MAXIMUM_CONNECTIONS_PER_ADDRESS,
        ),
        ("maximumMessageBytes", crate::MAXIMUM_MESSAGE_BYTES),
        ("maximumMessageFrames", crate::MAXIMUM_MESSAGE_FRAMES),
        ("messageBytesBudget", crate::MESSAGE_BYTES_BUDGET),
        ("maximumOutboxBytes", crate::MAXIMUM_OUTBOX_BYTES),
        ("maximumUnsentBytes", crate::MAXIMUM_UNSENT_BYTES),
        ("maximumWait", milliseconds(crate::MAXIMUM_WAIT)),
        ("maximumWaitingExchanges", crate::MAXIMUM_WAITING_EXCHANGES),
        (
            "minimumBodyBytesPerSecond",
            crate::MINIMUM_BODY_BYTES_PER_SECOND,
        ),
        (
            "minimumSendBytesPerSecond",
            crate::MINIMUM_SEND_BYTES_PER_SECOND,
        ),
        ("sendGracePeriod", milliseconds(crate::SEND_GRACE_PERIOD)),
        ("acceptTimeout", milliseconds(crate::ACCEPT_TIMEOUT)),
        (
            "maximumEnvelopePartsBytes",
            crate::MAXIMUM_ENVELOPE_PARTS_BYTES,
        ),
        (
            "heldBytesBudget",
            crate::broker::participant::HELD_BYTES_BUDGET,
        ),
    ]
    .into_iter()
    .map(|(name, bound)| (name.to_owned(), Value::from(bound)))
    .collect();

    assert_eq!(&taken, stated, "each bound as the file states it");
}
