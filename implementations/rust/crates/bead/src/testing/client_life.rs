//! What a transport's client does alike whatever its transport (spec 15.15, decision 0063): the
//! bodies of the tests that the four clients' files name alike, each driven through its own
//! client, beside a server of its own.

use core::fmt;
use core::sync::atomic::{AtomicBool, Ordering};
use core::task::Poll;
use core::time::Duration;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::{Activity, Instant, SteppingClock, patience, rest, spawn};
use crate::failures::errors::{ProgrammerError, TransportError};
use crate::router::types::{BoxFuture, ConnectionHandle, RouterError, TransportMessage};
use crate::runtime::clock::{Clock, Schedule, SharedClock, Timer, TimerCallback};
use crate::runtime::lock::locked;
use crate::transport::{
    CONNECT_CANCELLED, CONNECT_DISPOSED, ClientListener, ClientTransport, Connect,
    RECONNECTION_CANCELLED, ReadyState, RouterClientTransport, ServerListener,
    TransportClientDisconnectOptions, TransportClientReconnectOptions,
};

const PATIENCE: Duration = Duration::from_secs(10);

/// A connect's timeout, where a test ends it by its clock.
pub(crate) const TIMEOUT: Duration = Duration::from_millis(100);

/// What a connect is given beside its target.
#[derive(Debug, Clone, Default)]
pub(crate) struct ConnectWith {
    pub(crate) signal: Option<CancellationToken>,
    pub(crate) timeout: Option<Duration>,
}

/// A transport's clients, beside a server of its own they connect to.
pub(crate) trait Clients: Clone + Send + Sync + 'static {
    type Client: ClientTransport + Clone + 'static;

    fn client(&self) -> Self::Client;

    fn connect(&self, client: &Self::Client, with: ConnectWith) -> Connect;

    /// The connections its server holds.
    fn held(&self) -> usize;

    /// Done once anything still under way would have been told.
    fn rested(&self) -> BoxFuture<()>;
}

/// `future`'s output, within a patience.
pub(crate) async fn within<F: Future>(future: F) -> F::Output {
    patience(PATIENCE, future)
        .await
        .expect("what was waited for, within patience")
}

async fn until<F: Fn() -> bool + Send + Sync>((what, holds): (&str, F)) {
    let waited = patience(PATIENCE, async {
        while !holds() {
            rest(Duration::from_millis(2)).await;
        }
    })
    .await;

    assert!(waited.is_ok(), "{what}, within patience");
}

/// What a client told, in order, as a test reads it.
#[derive(Debug, Default)]
pub(crate) struct Heard(Mutex<Vec<String>>);

impl Heard {
    /// What `client` tells from now on.
    pub(crate) fn of<C: ClientTransport>(client: &C) -> Arc<Self> {
        let heard = Arc::new(Self::default());

        client.listen(Arc::<Self>::clone(&heard));

        heard
    }

    pub(crate) fn events(&self) -> Vec<String> {
        locked(&self.0).clone()
    }

    fn push(&self, event: String) {
        locked(&self.0).push(event);
    }
}

impl ClientListener for Heard {
    fn on_message(&self, message: TransportMessage) {
        self.push(format!("message of {}", message.data.len()));
    }

    fn on_close(&self, was_clean: bool, is_quick: bool) {
        self.push(format!("close {was_clean} {is_quick}"));
    }

    fn on_reconnect(&self) {
        self.push("reconnect".to_owned());
    }

    fn on_error(&self, error: &RouterError) {
        self.push(format!("error {error}"));
    }
}

type Disposal = BoxFuture<Result<(), RouterError>>;

// a listener that runs what a test gives it as each reconnection starts
struct AtReconnect<F>(F);

impl<F: Fn() + Send + Sync> ClientListener for AtReconnect<F> {
    fn on_reconnect(&self) {
        (self.0)();
    }
}

fn one_attempt(signal: Option<CancellationToken>) -> TransportClientReconnectOptions {
    TransportClientReconnectOptions {
        maximum_attempts: Some(1),
        signal,
        ..TransportClientReconnectOptions::default()
    }
}

// a client connected, then closed unless it stays open, and what it tells from then on
async fn connected<C: Clients>(clients: &C, is_open: bool) -> (C::Client, Arc<Heard>) {
    let client = clients.client();

    within(clients.connect(&client, ConnectWith::default()))
        .await
        .expect("connected");

    if !is_open {
        within(
            client
                .disconnect(&TransportClientDisconnectOptions::default())
                .expect("open"),
        )
        .await;
    }

    let heard = Heard::of(&client);

    (client, heard)
}

fn words_of<T, E: fmt::Display>(outcome: Result<T, E>) -> String {
    outcome.map_or_else(|refused| refused.to_string(), |_| "let through".to_owned())
}

fn assert_cancelled(outcome: &Result<(), TransportError>) {
    assert!(
        matches!(outcome, Err(TransportError::Cancelled { message, .. }) if message == RECONNECTION_CANCELLED),
        "its reconnection cancelled: {outcome:?}"
    );
}

/// Item 1 of decision 0063: `reconnect` told once its client is reconnecting.
pub(crate) async fn is_reconnecting_as_reconnect_is_told<C: Clients>(clients: &C) {
    let mut opened = Vec::new();

    for was_open in [true, false] {
        let (client, heard) = connected(clients, was_open).await;
        let said: Arc<Mutex<Vec<String>>> = Arc::default();
        let asked: Arc<Mutex<Option<Connect>>> = Arc::default();
        let (saying, asking) = (Arc::clone(&said), Arc::clone(&asked));
        let (owned, connecting) = (client.clone(), clients.clone());

        client.listen(Arc::new(AtReconnect(move || {
            let sent = owned.send(TransportMessage {
                data: Bytes::from_static(&[1]),
                ..TransportMessage::default()
            });
            let disconnected = owned.disconnect(&TransportClientDisconnectOptions::default());
            let again = owned.reconnect(&TransportClientReconnectOptions::default());

            *locked(&asking) = Some(connecting.connect(&owned, ConnectWith::default()));
            locked(&saying).extend([
                owned.ready_state().said().to_owned(),
                words_of(sent),
                words_of(disconnected),
                words_of(again),
            ]);
        })));

        within(
            client
                .reconnect(&one_attempt(None))
                .expect("a reconnection"),
        )
        .await
        .expect("its attempt opened");

        let asked = locked(&asked).take().expect("its listener told");

        assert_eq!(
            words_of(within(asked).await),
            "the transport client is already reconnecting",
            "a connect, its client open before: {was_open}"
        );
        assert_eq!(
            *locked(&said),
            [
                "reconnecting",
                "the transport client is reconnecting, not open",
                "the transport client is reconnecting, not open",
                "the transport client is already reconnecting",
            ],
            "its state, a send, a disconnect and a second reconnect, its client open before: {was_open}"
        );
        opened.push((client, heard));
    }

    until(("the connection replaced ended", || clients.held() == 2)).await;
    clients.rested().await;

    for (client, heard) in opened {
        assert_eq!(heard.events(), ["reconnect"], "told once, no close");
        assert_eq!(client.ready_state(), ReadyState::Open, "opened once");
        within(client.dispose()).await.expect("disposed");
    }

    until(("every connection ended", || clients.held() == 0)).await;
}

/// Items 1 and 21: a dispose made as `reconnect` is told ends the reconnection, no close told.
pub(crate) async fn is_disposed_as_reconnect_is_told<C: Clients>(clients: &C) {
    let mut disposed = Vec::new();

    for was_open in [true, false] {
        let (client, heard) = connected(clients, was_open).await;
        let disposal: Arc<Mutex<Option<Disposal>>> = Arc::default();
        let (disposing, owned) = (Arc::clone(&disposal), client.clone());

        client.listen(Arc::new(AtReconnect(move || {
            *locked(&disposing) = Some(owned.dispose());
        })));

        let reconnection = client.reconnect(&one_attempt(None)).expect("let through");
        let disposal = locked(&disposal).take().expect("its listener told");

        within(disposal).await.expect("disposed");
        assert_eq!(client.ready_state(), ReadyState::Closed, "{was_open}");
        assert_cancelled(&within(reconnection).await);
        disposed.push((client, heard));
    }

    until(("every connection ended", || clients.held() == 0)).await;
    clients.rested().await;

    for (client, heard) in disposed {
        assert_eq!(heard.events(), ["reconnect"], "no close told");
        assert_eq!(client.ready_state(), ReadyState::Closed, "closed still");
    }

    assert_eq!(clients.held(), 0, "nothing opened since");
}

/// Done in the turn `client` opens: polled again each turn, so it runs before what its opening
/// wakes.
pub(crate) async fn opened<C: ClientTransport>(client: &C) {
    core::future::poll_fn(|context| {
        if client.ready_state() == ReadyState::Open {
            return Poll::Ready(());
        }

        context.waker().wake_by_ref();

        Poll::Pending
    })
    .await;
}

// what ends a reconnection as its attempt opened
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ending {
    Signal,
    Dispose,
    Disconnect,
}

/// Item 2: a reconnection ended as its last attempt opened, `rounds` times by each of its ends. On
/// one thread its end always comes before the reconnection reads its signal; on several it may come
/// after, and the reconnection has then settled with its connection.
pub(crate) async fn closes_what_its_last_attempt_opened<C: Clients>(
    clients: &C,
    (rounds, is_one_thread): (usize, bool),
) {
    let mut ended = Vec::new();
    let endings = [Ending::Signal, Ending::Dispose, Ending::Disconnect];

    for ending in endings
        .into_iter()
        .flat_map(|ending| core::iter::repeat_n(ending, rounds))
    {
        let (client, heard) = connected(clients, false).await;
        let signal = CancellationToken::new();
        let reconnection = client
            .reconnect(&one_attempt(Some(signal.clone())))
            .expect("let through");
        let owned = client.clone();
        let ends = spawn(async move {
            opened(&owned).await;

            match ending {
                Ending::Signal => signal.cancel(),
                Ending::Dispose => return Some(within(owned.dispose()).await.is_ok()),
                Ending::Disconnect => {
                    let closing = owned.disconnect(&TransportClientDisconnectOptions::default());

                    signal.cancel();

                    // on several threads the reconnection's own close can come first
                    if let Ok(closing) = closing {
                        within(closing).await;
                    }
                }
            }

            None
        });
        let settled = within(reconnection).await;

        heard.push("settled".to_owned());
        assert_ne!(
            within(ends).await.expect("ended"),
            Some(false),
            "{ending:?}"
        );

        if is_one_thread || settled.is_err() {
            assert_cancelled(&settled);
        }

        let is_kept = settled.is_ok() && ending == Ending::Signal;

        assert_eq!(
            client.ready_state(),
            if is_kept {
                ReadyState::Open
            } else {
                ReadyState::Closed
            },
            "{ending:?}, {settled:?}"
        );

        if ending == Ending::Signal {
            assert_eq!(
                heard.events(),
                if is_kept {
                    vec!["reconnect", "settled"]
                } else {
                    vec!["reconnect", "close true false", "settled"]
                },
                "its close told before its reconnection settled"
            );
        }

        ended.push((ending, is_kept, client, heard));
    }

    let kept = ended.iter().filter(|(_, is_kept, ..)| *is_kept).count();

    until(("what each let go of ended", || clients.held() == kept)).await;
    clients.rested().await;

    for (ending, is_kept, client, heard) in ended {
        let closes = heard
            .events()
            .into_iter()
            .filter(|event| event.starts_with("close"))
            .collect::<Vec<_>>();

        if is_kept {
            assert!(closes.is_empty(), "no close told: {closes:?}");
        } else {
            assert_eq!(closes, ["close true false"], "one close told, {ending:?}");
        }

        within(client.dispose()).await.expect("disposed");
    }

    until(("every connection ended", || clients.held() == 0)).await;
}

const ENDS: [&str; 3] = ["cancelled", "disposed", "timed out"];

fn assert_failed_by(end: &str, outcome: &Result<(), TransportError>) {
    let is_so = match (end, outcome) {
        ("cancelled", Err(TransportError::Cancelled { message, .. })) => {
            message == CONNECT_CANCELLED
        }
        ("disposed", Err(TransportError::Connect(error))) => error.message() == CONNECT_DISPOSED,
        ("timed out", Err(TransportError::TimedOut(timeout))) => *timeout == TIMEOUT,
        _ => false,
    };

    assert!(is_so, "{end} first: {outcome:?}");
}

/// Item 5: a connect fails by the first of its ends, of `clients` on `clock`, each end made in the
/// turn of the connect's call.
pub(crate) async fn fails_by_the_first_of_its_ends<C: Clients>(clients: &C, clock: &SteppingClock) {
    for (first, second) in ENDS
        .into_iter()
        .flat_map(|first| ENDS.into_iter().map(move |second| (first, second)))
        .filter(|(first, second)| first != second)
    {
        let client = clients.client();
        let heard = Heard::of(&client);
        let signal = CancellationToken::new();
        let connecting = clients.connect(
            &client,
            ConnectWith {
                signal: Some(signal.clone()),
                timeout: Some(TIMEOUT),
            },
        );
        let mut disposal = None;

        for end in [first, second] {
            match end {
                "cancelled" => signal.cancel(),
                "disposed" => disposal = Some(client.dispose()),
                _ => clock.tick(TIMEOUT),
            }
        }

        assert_failed_by(first, &within(connecting).await);

        if let Some(disposal) = disposal {
            within(disposal).await.expect("disposed");
        }

        assert_eq!(
            client.ready_state(),
            ReadyState::Closed,
            "{first}, {second}"
        );
        assert!(heard.events().is_empty(), "nothing told");
    }

    let client = clients.client();
    let signal = CancellationToken::new();

    signal.cancel();

    let before = clients.connect(
        &client,
        ConnectWith {
            signal: Some(signal),
            timeout: Some(TIMEOUT),
        },
    );

    assert_failed_by("cancelled", &within(before).await);
    assert_eq!(client.ready_state(), ReadyState::Uninitialized, "unmoved");
}

/// Item 5: a client its own clock disposes as it is asked for its connect's timer.
pub(crate) async fn fails_disposed_by_its_clock<C: Clients>(clients: &C, clock: &ToldClock) {
    let client = clients.client();
    let heard = Heard::of(&client);
    let owned = client.clone();

    clock.runs_at_timeout(move || drop(owned.dispose()));

    let connecting = clients.connect(
        &client,
        ConnectWith {
            signal: None,
            timeout: Some(TIMEOUT),
        },
    );

    assert_failed_by("disposed", &within(connecting).await);
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    clients.rested().await;
    assert!(heard.events().is_empty(), "nothing told");
    assert_eq!(clients.held(), 0, "nothing opened");
}

/// Item 3: a connect whose timeout its clock cannot arm.
pub(crate) async fn fails_where_its_clock_arms_no_timeout<C: Clients>(clients: &C) {
    let client = clients.client();
    let heard = Heard::of(&client);
    let refused = within(clients.connect(&client, ConnectWith::default())).await;

    assert!(
        matches!(&refused, Err(TransportError::Refused(refusal)) if refusal.message() == REFUSAL),
        "what its clock refused: {refused:?}"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    clients.rested().await;
    assert!(heard.events().is_empty(), "nothing told");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed still");
}

/// Item 5: `rounds` connects, each crossed by a dispose `crossing` makes, which either fails its
/// connect, no close told, or closes what it opened, one clean close told; gives how many opened.
// ! a round meets the crossing by chance alone: a pass proves little, a failure is a fault
pub(crate) async fn is_crossed_by_its_dispose<C, D, F>(
    clients: &C,
    (rounds, crossing): (usize, D),
) -> usize
where
    C: Clients,
    D: Fn(usize, C::Client) -> F,
    F: Future<Output = ()>,
{
    let mut settled = Vec::new();

    for round in 0..rounds {
        let client = clients.client();
        let heard = Heard::of(&client);
        let connecting = clients.connect(&client, ConnectWith::default());
        let disposed = crossing(round, client.clone());
        let connected = within(connecting).await;

        within(disposed).await;
        assert_eq!(client.ready_state(), ReadyState::Closed, "round {round}");

        if connected.is_err() {
            assert_failed_by("disposed", &connected);
        }

        settled.push((connected.is_ok(), heard));
    }

    clients.rested().await;

    for (round, (is_opened, heard)) in settled.iter().enumerate() {
        assert_eq!(
            heard.events(),
            if *is_opened {
                vec!["close true false"]
            } else {
                Vec::new()
            },
            "round {round}, its connect opened: {is_opened}"
        );
    }

    settled.iter().filter(|(is_opened, _)| *is_opened).count()
}

/// Cancels a connect on the server's turn that draws its connection.
pub(crate) struct CancelAsDrawn(pub(crate) CancellationToken);

impl ServerListener for CancelAsDrawn {
    fn on_connection(&self, _handle: &ConnectionHandle) {
        self.0.cancel();
    }
}

/// A connect cancelled as its server draws its connection never opens and tells no close.
/// The outcome holds whether the signal's watch or the opening reads the cancel first.
pub(crate) async fn is_cancelled_as_it_opens<C: Clients>(clients: &C, signal: CancellationToken) {
    let client = clients.client();
    let heard = Heard::of(&client);
    let outcome = within(clients.connect(
        &client,
        ConnectWith {
            signal: Some(signal.clone()),
            ..ConnectWith::default()
        },
    ))
    .await;

    assert!(signal.is_cancelled(), "its server answered");
    assert!(
        matches!(outcome, Err(TransportError::Cancelled { ref message, ref source }) if message == CONNECT_CANCELLED && source.is_none())
    );
    assert_eq!(client.ready_state(), ReadyState::Closed);
    clients.rested().await;
    assert_eq!(clients.held(), 0, "its server heard the end");
    assert_eq!(client.ready_state(), ReadyState::Closed);
    assert_eq!(heard.events(), Vec::<String>::new());
}

/// A dispose from another worker of the runtime, spread over twice the time a connect of `clients`
/// takes.
pub(crate) async fn from_another_worker<C: Clients>(
    clients: &C,
) -> impl Fn(usize, C::Client) -> BoxFuture<()> + use<C> {
    let start = Instant::now();

    for _ in 0..10 {
        let client = clients.client();

        within(clients.connect(&client, ConnectWith::default()))
            .await
            .expect("connected");
        within(client.dispose()).await.expect("disposed");
    }

    let span = start.elapsed().div_f64(5.0);

    move |round, client| {
        let waiting = span.mul_f64(f64::from(u32::try_from(round % 200).unwrap_or(0)) / 200.0);
        let disposing = spawn(async move {
            spun(waiting);
            client.dispose().await
        });

        Box::pin(async move {
            disposing.await.expect("joined").expect("disposed");
        })
    }
}

/// Holds the thread it runs on for `span`: a timer is too coarse for what it spreads.
pub(crate) fn spun(span: Duration) {
    let start = Instant::now();

    while start.elapsed() < span {
        core::hint::spin_loop();
    }
}

/// What a clock that refuses a timer says.
pub(crate) const REFUSAL: &str = "the clock refuses this timer";

type Hook = Box<dyn FnOnce() + Send>;

/// A clock over another, which refuses every timer while told to, or runs what a test gave it as
/// it is asked for a timer of [`TIMEOUT`].
pub(crate) struct ToldClock {
    clock: SharedClock,
    is_refusing: AtomicBool,
    hook: Mutex<Option<Hook>>,
}

impl ToldClock {
    pub(crate) fn over(clock: SharedClock) -> Arc<Self> {
        Arc::new(Self {
            clock,
            is_refusing: AtomicBool::new(false),
            hook: Mutex::default(),
        })
    }

    pub(crate) fn refuses(&self) {
        self.is_refusing.store(true, Ordering::SeqCst);
    }

    /// Runs `hook` once, as a timer of [`TIMEOUT`] is next asked for.
    pub(crate) fn runs_at_timeout<F: FnOnce() + Send + 'static>(&self, hook: F) {
        *locked(&self.hook) = Some(Box::new(hook));
    }
}

impl fmt::Debug for ToldClock {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("ToldClock").finish_non_exhaustive()
    }
}

impl Clock for ToldClock {
    fn monotonic(&self) -> Duration {
        self.clock.monotonic()
    }

    fn wall(&self) -> SystemTime {
        self.clock.wall()
    }

    fn arm(
        &self,
        schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, ProgrammerError> {
        if self.is_refusing.load(Ordering::SeqCst) {
            return Err(ProgrammerError::new(REFUSAL));
        }

        if schedule == Schedule::Once(TIMEOUT) {
            let hook = locked(&self.hook).take();

            if let Some(hook) = hook {
                hook();
            }
        }

        self.clock.arm(schedule, callback)
    }

    fn activity(&self) -> Option<Arc<Activity>> {
        self.clock.activity()
    }
}
