//! What a debugging point has to show (debugging 14.2; decision 0065): the servers, the clients and
//! the participants an application registers, each listened to only while a tool watches.

use core::fmt;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use super::debug_records::{DebugTold, DebugToldListener};
use crate::broker::participant::BrokerParticipant;
use crate::client::Client;
use crate::envelope::constants::SERVER_CONNECTION_HANDLE;
use crate::router::types::ConnectionHandle;
use crate::runtime::clock::{SharedClock, milliseconds_since_epoch};
use crate::runtime::lock::locked;
use crate::server::Server;
use crate::transport::{ClientListener, ClientTransport, ServerListener};

#[cfg(test)]
mod tests;

/// What a source is a source of (debugging 14.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DebugSide {
    Client,
    Participant,
    Server,
}

impl DebugSide {
    /// The side as the companion names it.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Client => "client",
            Self::Participant => "participant",
            Self::Server => "server",
        }
    }
}

/// What stops a watch: called once, it takes away the listeners its watch added.
pub(crate) type DebugStop = Box<dyn FnOnce() + Send>;

// how a source is listened to: what it returns stops listening
type Watch = Arc<dyn Fn(DebugToldListener) -> DebugStop + Send + Sync>;

/// What gives a source's metrics as text.
pub type DebugExposition = Arc<dyn Fn() -> Option<String> + Send + Sync>;

/// What a source is given beside what it shows.
#[derive(Clone)]
#[non_exhaustive]
pub struct DebugSourceOptions {
    /// What a tool calls it.
    pub name: String,
    /// What a tool reads as its metrics: its registry's exposition, or that text with the
    /// application's own families in it. None when not given; a participant's source has none.
    pub exposition: Option<DebugExposition>,
}

impl DebugSourceOptions {
    /// A source called `name`, with no exposition.
    #[must_use]
    pub fn new(name: &str) -> Self {
        Self {
            name: name.to_owned(),
            exposition: None,
        }
    }
}

impl fmt::Debug for DebugSourceOptions {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DebugSourceOptions")
            .field("name", &self.name)
            .field("exposition", &self.exposition.is_some())
            .finish()
    }
}

/// A part of an application that a debugging point shows: a server's, a client's or a participant's
/// source, which the application registers and reads nothing of.
#[derive(Clone)]
pub struct DebugSource {
    side: DebugSide,
    options: DebugSourceOptions,
    watch: Watch,
}

impl fmt::Debug for DebugSource {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DebugSource")
            .field("side", &self.side)
            .field("options", &self.options)
            .finish_non_exhaustive()
    }
}

impl DebugSource {
    /// A source of `side`, listened to by `watch`.
    pub(crate) fn new((side, options): (DebugSide, &DebugSourceOptions), watch: Watch) -> Self {
        Self {
            side,
            options: options.clone(),
            watch,
        }
    }

    /// What a tool calls it.
    pub(crate) fn name(&self) -> &str {
        &self.options.name
    }

    /// What it is a source of.
    pub(crate) const fn side(&self) -> DebugSide {
        self.side
    }

    /// Its registry's exposition, or none.
    pub(crate) fn exposition(&self) -> Option<String> {
        self.options
            .exposition
            .as_ref()
            .and_then(|exposition| exposition())
    }

    /// Listens to its events; what it returns stops listening.
    pub(crate) fn watch(&self, listener: DebugToldListener) -> DebugStop {
        (self.watch)(listener)
    }
}

/// A source registered, by the number its records carry.
#[derive(Debug, Clone)]
pub(crate) struct RegisteredSource {
    /// Its number, from 1.
    pub(crate) id: u32,
    /// The source.
    pub(crate) source: DebugSource,
}

/// What hears of the sources: each registered, those already there first, and each withdrawn.
pub(crate) trait DebugSourcesListener: Send + Sync {
    /// A source is there.
    fn on_registered(&self, registered: &RegisteredSource);

    /// The source of that number is there no more: told twice, when it goes as the listener is
    /// told of it.
    fn on_withdrawn(&self, id: u32);
}

#[derive(Default)]
struct Held {
    last: u32,
    sources: BTreeMap<u32, RegisteredSource>,
    listeners: Vec<Arc<dyn DebugSourcesListener>>,
}

/// The sources of one process, for one debugging point or several. A clone is the same set.
#[derive(Clone, Default)]
pub struct DebugSources {
    // ! never held while a listener is told, which takes the locks of what it listens to
    held: Arc<Mutex<Held>>,
}

impl fmt::Debug for DebugSources {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DebugSources")
            .field("sources", &self.list())
            .finish_non_exhaustive()
    }
}

impl DebugSources {
    /// An empty set of sources.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// The sources registered, in the order they were.
    pub(crate) fn list(&self) -> Vec<RegisteredSource> {
        locked(&self.held).sources.values().cloned().collect()
    }

    /// Registers a source, and gives its number, which [`DebugSources::withdraw`] takes.
    #[expect(
        clippy::must_use_candidate,
        reason = "a source an application never withdraws needs no number"
    )]
    pub fn register(&self, source: DebugSource) -> u32 {
        let (registered, listeners) = {
            let mut held = locked(&self.held);
            let id = held.last.saturating_add(1);
            let registered = RegisteredSource { id, source };

            held.last = id;
            held.sources.insert(id, registered.clone());
            (registered, held.listeners.clone())
        };

        for listener in listeners {
            listener.on_registered(&registered);
        }

        registered.id
    }

    /// Withdraws the source numbered `id`, when it is there.
    pub fn withdraw(&self, id: u32) {
        let listeners = {
            let mut held = locked(&self.held);

            if held.sources.remove(&id).is_none() {
                return;
            }

            held.listeners.clone()
        };

        for listener in listeners {
            listener.on_withdrawn(id);
        }
    }

    /// Tells `listener` every source, now and later, until [`DebugSources::unfollow`].
    pub(crate) fn follow(&self, listener: &Arc<dyn DebugSourcesListener>) {
        let there: Vec<RegisteredSource> = {
            let mut held = locked(&self.held);

            held.listeners.push(Arc::clone(listener));
            held.sources.values().cloned().collect()
        };

        for registered in there {
            listener.on_registered(&registered);

            // ! withdrawn since the sources were read, before the listener was told of it
            if !locked(&self.held).sources.contains_key(&registered.id) {
                listener.on_withdrawn(registered.id);
            }
        }
    }

    /// Tells `listener` no more.
    pub(crate) fn unfollow(&self, listener: &Arc<dyn DebugSourcesListener>) {
        locked(&self.held)
            .listeners
            .retain(|held| !Arc::ptr_eq(held, listener));
    }
}

fn now(clock: &SharedClock) -> i64 {
    milliseconds_since_epoch(clock.wall())
}

struct Connections {
    clock: SharedClock,
    listener: DebugToldListener,
}

impl Connections {
    fn tell(&self, (connection_handle, is_open): (&ConnectionHandle, bool)) {
        (self.listener)(DebugTold::Connection {
            at: now(&self.clock),
            connection_handle,
            is_open,
        });
    }
}

impl ServerListener for Connections {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        self.tell((connection_handle, true));
    }

    fn on_close(&self, _was_clean: bool, connection_handle: &ConnectionHandle) {
        self.tell((connection_handle, false));
    }
}

impl ClientListener for Connections {
    fn on_close(&self, _was_clean: bool, _is_quick: bool) {
        self.tell((&Arc::from(SERVER_CONNECTION_HANDLE), false));
    }

    fn on_reconnect(&self) {
        self.tell((&Arc::from(SERVER_CONNECTION_HANDLE), false));
    }
}

/// A server, as a source: its calls, its envelopes and its connections.
#[must_use]
pub fn server_debug_source_of(server: &Server, options: &DebugSourceOptions) -> DebugSource {
    let server = server.clone();

    DebugSource::new(
        (DebugSide::Server, options),
        Arc::new(move |listener| {
            let server = server.clone();
            let clock = server.router().clock();
            let connections: Arc<dyn ServerListener> = Arc::new(Connections {
                clock: Arc::clone(&clock),
                listener: Arc::clone(&listener),
            });
            let call = server.services().on_debug({
                let listener = Arc::clone(&listener);

                Arc::new(move |error, event| listener(DebugTold::Call { error, event }))
            });
            let envelope = server
                .router()
                .on_debug(Arc::new(move |direction, envelope| {
                    listener(DebugTold::Envelope {
                        at: now(&clock),
                        direction,
                        envelope,
                    });
                }));

            server.transport().listen(Arc::clone(&connections));

            Box::new(move || {
                server.services().off(call);
                server.router().off(envelope);
                server.transport().unlisten(&connections);
            })
        }),
    )
}

/// A client, as a source: its calls, its envelopes and its connection's end.
#[must_use]
pub fn client_debug_source_of<T: ClientTransport + ?Sized>(
    client: &Client<T>,
    options: &DebugSourceOptions,
) -> DebugSource {
    let client = client.clone();

    DebugSource::new(
        (DebugSide::Client, options),
        Arc::new(move |listener| {
            let client = client.clone();
            let clock = client.router().clock();
            let connections: Arc<dyn ClientListener> = Arc::new(Connections {
                clock: Arc::clone(&clock),
                listener: Arc::clone(&listener),
            });
            let call = client.services().on_debug({
                let listener = Arc::clone(&listener);

                Arc::new(move |error, event| listener(DebugTold::Call { error, event }))
            });
            let envelope = client
                .router()
                .on_debug(Arc::new(move |direction, envelope| {
                    listener(DebugTold::Envelope {
                        at: now(&clock),
                        direction,
                        envelope,
                    });
                }));

            client.transport().listen(Arc::clone(&connections));

            Box::new(move || {
                client.services().off(call);
                client.router().off(envelope);
                client.transport().unlisten(&connections);
            })
        }),
    )
}

/// A broker's participant, as a source: its own events, and no exposition.
#[must_use]
pub fn participant_debug_source_of(
    participant: &BrokerParticipant,
    options: &DebugSourceOptions,
) -> DebugSource {
    let participant = participant.clone();

    DebugSource::new(
        (
            DebugSide::Participant,
            &DebugSourceOptions::new(&options.name),
        ),
        Arc::new(move |listener| {
            let participant = participant.clone();
            let clock = participant.clock();
            let heard = participant.on_debug(Arc::new(move |event| {
                listener(DebugTold::Participant {
                    at: now(&clock),
                    event,
                });
            }));

            Box::new(move || participant.off(heard))
        }),
    )
}
