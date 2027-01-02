use core::cell::Cell;
use std::error::Error;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::SystemTime;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, mpsc};
use tungstenite::handshake::server::{
    Callback, ErrorResponse, Request as UpgradeRequest, Response as Answer,
};
use tungstenite::protocol::Message;

use super::*;
use crate::testing::closed_port::{blocked_port_listener, closed_port, started_alone_on};
use crate::testing::{
    Instant, SteppingClock, is_excused, patience, platform_clock, spawn, vectors, yield_now,
};
use crate::transport::TransportServerStartOptions;
use crate::websocket::transport_server::{
    WebSocketTransportServer, WebSocketTransportServerOptions,
};
use crate::{ServerTransport, TransportServerAddress};

mod alike;
mod opened;
mod reconnection;
mod tls;

const PATIENCE: Duration = Duration::from_secs(10);

// a bearer credential, as RFC 6750 §2.1 writes one
const BEARER: &str = "Bearer mF_9.B5f-4.1JqM";
// the words of every host's refusal, which name nothing of it (spec 13.4)
const NO_HOST: &str = "the host given is no host name a client dials";
const SUBPROTOCOL_REFUSAL: &str =
    "a connect's subprotocols are tokens, no two alike in any ASCII case";

// the refusals a server answers an upgrade with: one of the transport's own, marked, and one
// unmarked
const FORBIDDEN: &str = "HTTP/1.1 403 Forbidden\r\nbead-refusal: host-refused\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
const BAD_GATEWAY: &str =
    "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";

const LOOPBACK: &str = "127.0.0.1";

// ── What a client tells ──────────────────────────────────────────────────────────────────────

#[derive(Default)]
struct Told {
    messages: Vec<Bytes>,
    texts: Vec<bool>,
    closes: Vec<(bool, bool)>,
    errors: Vec<String>,
    reconnects: usize,
}

#[derive(Default)]
struct Recorder {
    told: Mutex<Told>,
    changed: Notify,
}

impl Recorder {
    fn record<F: FnOnce(&mut Told)>(&self, record: F) {
        record(&mut self.told.lock().unwrap());
        self.changed.notify_waiters();
    }

    fn messages(&self) -> Vec<Bytes> {
        self.told.lock().unwrap().messages.clone()
    }

    fn texts(&self) -> Vec<bool> {
        self.told.lock().unwrap().texts.clone()
    }

    fn closes(&self) -> Vec<(bool, bool)> {
        self.told.lock().unwrap().closes.clone()
    }

    fn errors(&self) -> Vec<String> {
        self.told.lock().unwrap().errors.clone()
    }
}

impl ClientListener for Recorder {
    fn on_message(&self, message: TransportMessage) {
        self.record(|told| {
            told.texts.push(message.is_text);
            told.messages.push(message.data);
        });
    }

    fn on_close(&self, was_clean: bool, is_quick: bool) {
        self.record(|told| told.closes.push((was_clean, is_quick)));
    }

    fn on_reconnect(&self) {
        self.record(|told| told.reconnects = told.reconnects.saturating_add(1));
    }

    fn on_error(&self, error: &RouterError) {
        self.record(|told| told.errors.push(error.to_string()));
    }
}

fn recorded(client: &WebSocketTransportClient) -> Arc<Recorder> {
    let recorder = Arc::new(Recorder::default());

    client.listen(Arc::<Recorder>::clone(&recorder));

    recorder
}

// ── Clients and servers ──────────────────────────────────────────────────────────────────────

fn client_of(options: &WebSocketTransportClientOptions) -> WebSocketTransportClient {
    WebSocketTransportClient::new(options).unwrap()
}

fn client() -> WebSocketTransportClient {
    client_of(&WebSocketTransportClientOptions::default())
}

fn stepping() -> Arc<SteppingClock> {
    SteppingClock::new(SystemTime::UNIX_EPOCH)
}

fn stepping_client(clock: &Arc<SteppingClock>) -> WebSocketTransportClient {
    client_of(&WebSocketTransportClientOptions {
        clock: Some(Arc::<SteppingClock>::clone(clock)),
        ..WebSocketTransportClientOptions::default()
    })
}

fn to(port: u16) -> WebSocketTransportClientConnectOptions {
    WebSocketTransportClientConnectOptions::new(LOOPBACK, port)
}

async fn settled(connecting: Connect) -> Result<(), TransportError> {
    patience(PATIENCE, connecting)
        .await
        .expect("the connect settles within patience")
}

fn is_state(client: &WebSocketTransportClient, ready: ReadyState) -> bool {
    client.ready_state() == ready
}

async fn has_ipv6_loopback() -> bool {
    TcpListener::bind((Ipv6Addr::LOCALHOST, 0)).await.is_ok()
}

/// A server that upgrades each request as `ws` does, answering the first subprotocol offered,
/// until it is told a refusal, then answers each upgrade with it; it holds each upgrade it took.
struct Hearing {
    port: u16,
    // the head of each upgrade it took
    heard: Arc<Mutex<Vec<UpgradeRequest>>>,
    // each socket that reached it, upgraded or not
    accepted: Arc<AtomicUsize>,
    // the refusal it answers each upgrade with from now on, none upgrading
    refusal: Arc<Mutex<Option<&'static str>>>,
    upgraded: tokio::sync::Mutex<mpsc::UnboundedReceiver<Peer>>,
    stop: CancellationToken,
}

impl Drop for Hearing {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

impl Hearing {
    // the Authorization lines of each upgrade it took, as they came
    fn authorizations(&self) -> Vec<Vec<String>> {
        self.heard
            .lock()
            .unwrap()
            .iter()
            .map(|request| {
                request
                    .headers()
                    .get_all(AUTHORIZATION)
                    .iter()
                    .map(|value| value.to_str().unwrap().to_owned())
                    .collect()
            })
            .collect()
    }

    async fn next_upgraded(&self) -> Peer {
        let mut upgraded = self.upgraded.lock().await;

        patience(PATIENCE, upgraded.recv()).await.unwrap().unwrap()
    }
}

// what hears an upgrade: its head kept, and the first subprotocol it offered answered, as ws answers
struct Heard(Arc<Mutex<Vec<UpgradeRequest>>>);

impl Callback for Heard {
    fn on_request(
        self,
        request: &UpgradeRequest,
        mut answer: Answer,
    ) -> Result<Answer, ErrorResponse> {
        self.0.lock().unwrap().push(request.clone());

        if let Some(offered) = request
            .headers()
            .get(SEC_WEBSOCKET_PROTOCOL)
            .and_then(|offered| offered.to_str().ok())
            .and_then(|offered| offered.split(',').next())
        {
            answer.headers_mut().insert(
                SEC_WEBSOCKET_PROTOCOL,
                HeaderValue::from_str(offered.trim()).unwrap(),
            );
        }

        Ok(answer)
    }
}

async fn hearing(refusal: Option<&'static str>) -> Hearing {
    hearing_on((IpAddr::V4(Ipv4Addr::LOCALHOST), refusal)).await
}

async fn hearing_on((address, refusal): (IpAddr, Option<&'static str>)) -> Hearing {
    let listener = TcpListener::bind((address, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let heard: Arc<Mutex<Vec<UpgradeRequest>>> = Arc::default();
    let accepted = Arc::new(AtomicUsize::new(0));
    let (taken, upgraded) = mpsc::unbounded_channel();
    let stop = CancellationToken::new();
    let refusal = Arc::new(Mutex::new(refusal));
    let (hearing, counting, refusing, stopping) = (
        Arc::clone(&heard),
        Arc::clone(&accepted),
        Arc::clone(&refusal),
        stop.clone(),
    );

    spawn(async move {
        loop {
            let Some(Ok((mut socket, _))) = first_value(&stopping, listener.accept()).await else {
                return;
            };

            counting.fetch_add(1, Ordering::SeqCst);

            let refused = *refusing.lock().unwrap();
            let hearing = Arc::clone(&hearing);
            let taken = taken.clone();

            spawn(async move {
                if let Some(refusal) = refused {
                    head_of(&mut socket).await;
                    socket.write_all(refusal.as_bytes()).await.ok();
                    socket.shutdown().await.ok();

                    return;
                }

                let upgrading = tokio_tungstenite::accept_hdr_async(socket, Heard(hearing));

                if let Ok(upgraded) = upgrading.await {
                    taken.send(peer_of(upgraded)).ok();
                }
            });
        }
    });

    Hearing {
        port,
        heard,
        accepted,
        refusal,
        upgraded: tokio::sync::Mutex::new(upgraded),
        stop,
    }
}

/// A connection a server took, as `ws` holds one: read all along, its close answered at once.
/// What it reads is handed to the test, and what the test sends goes out on it; dropped, it drops
/// its socket.
struct Peer {
    inbound: mpsc::UnboundedReceiver<Message>,
    outbound: mpsc::UnboundedSender<Message>,
}

impl Peer {
    // the next message it read; none once its connection ended
    async fn next(&mut self) -> Option<Message> {
        patience(PATIENCE, self.inbound.recv())
            .await
            .expect("a message or the end within patience")
    }

    fn send(&self, message: Message) {
        self.outbound.send(message).ok();
    }

    // the status of the close it read, the messages before it passed; none once its connection
    // ended without one
    async fn close_code(&mut self) -> Option<u16> {
        loop {
            if let Message::Close(frame) = self.next().await? {
                return frame.map(|frame| u16::from(frame.code));
            }
        }
    }

    // waits for the end of its connection
    async fn ended(&mut self) {
        while self.next().await.is_some() {}
    }
}

fn peer_of<S>(upgraded: WebSocketStream<S>) -> Peer
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (inbound_sender, inbound) = mpsc::unbounded_channel();
    let (outbound, mut outbound_receiver) = mpsc::unbounded_channel::<Message>();

    spawn(async move {
        let (mut sink, mut stream) = upgraded.split();

        loop {
            tokio::select! {
                read = stream.next() => match read {
                    Some(Ok(message)) => {
                        inbound_sender.send(message).ok();
                    }
                    Some(Err(_)) | None => return,
                },
                sent = outbound_receiver.recv() => match sent {
                    Some(message) => {
                        if sink.send(message).await.is_err() {
                            return;
                        }
                    }
                    None => return,
                },
            }
        }
    });

    Peer { inbound, outbound }
}

/// A listener that takes each socket and answers nothing: a handshake held for ever.
struct Holding {
    port: u16,
    held: mpsc::UnboundedReceiver<TcpStream>,
    stop: CancellationToken,
}

impl Drop for Holding {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

impl Holding {
    async fn next(&mut self) -> TcpStream {
        patience(PATIENCE, self.held.recv()).await.unwrap().unwrap()
    }
}

async fn holding() -> Holding {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (take, held) = mpsc::unbounded_channel();
    let stop = CancellationToken::new();
    let stopping = stop.clone();

    spawn(async move {
        while let Some(Ok((socket, _))) = first_value(&stopping, listener.accept()).await {
            take.send(socket).ok();
        }
    });

    Holding { port, held, stop }
}

// `future`'s output, or none once `stop` is cancelled
async fn first_value<F: Future>(stop: &CancellationToken, future: F) -> Option<F::Output> {
    let mut cancelled = pin!(stop.cancelled());
    let mut future = pin!(future);

    poll_fn(|context| {
        if cancelled.as_mut().poll(context).is_ready() {
            return Poll::Ready(None);
        }

        future.as_mut().poll(context).map(Some)
    })
    .await
}

// reads a request's head, to its blank line
async fn head_of(socket: &mut TcpStream) -> Vec<u8> {
    let mut head = Vec::new();
    let mut byte = [0_u8; 1];

    patience(PATIENCE, async {
        while !head.ends_with(b"\r\n\r\n") {
            match socket.read(&mut byte).await {
                Ok(0) | Err(_) => break,
                Ok(_) => head.push(byte[0]),
            }
        }
    })
    .await
    .expect("request head read in time");

    head
}

// whether a socket a client let go of ends, its peer's read meeting its end
async fn ends(socket: &mut TcpStream) -> bool {
    let mut chunk = [0_u8; 1_024];

    patience(PATIENCE, async {
        loop {
            match socket.read(&mut chunk).await {
                Ok(0) | Err(_) => return true,
                Ok(_) => {}
            }
        }
    })
    .await
    .unwrap_or(false)
}

fn is_cancelled(outcome: &Result<(), TransportError>) -> bool {
    matches!(outcome, Err(TransportError::Cancelled { .. }))
}

fn is_timed_out(outcome: &Result<(), TransportError>, after: Duration) -> bool {
    matches!(outcome, Err(TransportError::TimedOut(timeout)) if *timeout == after)
}

fn is_disposed(outcome: &Result<(), TransportError>) -> bool {
    matches!(outcome, Err(TransportError::Connect(error)) if error.message() == DISPOSED)
}

// the source of a connect's failure, as its message says it
fn source_of(outcome: &Result<(), TransportError>) -> Option<String> {
    match outcome {
        Err(TransportError::Connect(error)) => error.source().map(ToString::to_string),
        _ => None,
    }
}

// the three ways an attempt ends before its socket opens
#[derive(Debug, Clone, Copy)]
enum Ending {
    Cancel,
    Timeout,
    Dispose,
}

const ENDINGS: [Ending; 3] = [Ending::Cancel, Ending::Timeout, Ending::Dispose];

// what an attempt is ended by: its client, its clock and its signal
struct Ends<'a> {
    client: &'a WebSocketTransportClient,
    clock: &'a Arc<SteppingClock>,
    signal: &'a CancellationToken,
}

async fn end(ending: Ending, ends: &Ends<'_>) {
    match ending {
        Ending::Cancel => ends.signal.cancel(),
        Ending::Timeout => ends.clock.advance(Duration::from_millis(100)).await,
        Ending::Dispose => ends.client.inner.drop_all(),
    }
}

fn is_ended_by(ending: Ending, outcome: &Result<(), TransportError>) -> bool {
    match ending {
        Ending::Cancel => is_cancelled(outcome),
        Ending::Timeout => is_timed_out(outcome, Duration::from_millis(100)),
        Ending::Dispose => is_disposed(outcome),
    }
}

// a connect on `clock` to `port`, with a timeout of 100 ms and `signal`
fn ending_target(port: u16, signal: &CancellationToken) -> WebSocketTransportClientConnectOptions {
    WebSocketTransportClientConnectOptions {
        timeout: Some(Duration::from_millis(100)),
        signal: Some(signal.clone()),
        ..to(port)
    }
}

// ── Its connect ──────────────────────────────────────────────────────────────────────────────

// a provider that counts each time it is asked, and hands a bearer credential
fn counting(asked: &Arc<AtomicUsize>) -> CredentialProvider {
    let asked = Arc::clone(asked);

    Arc::new(move |_signal| {
        asked.fetch_add(1, Ordering::SeqCst);

        Box::pin(async { Ok(BEARER.to_owned()) })
    })
}

// spec 15.40: the request line of each upgrade, as it came, with no server judging its path
#[tokio::test]
async fn sends_the_path_its_pathname_writes_octet_for_octet_in_its_upgrade() {
    let written = [
        ("bead path ", "/bead%20path%20"),
        ("bead%41path", "/bead%41path"),
        ("bead|path", "/bead%7Cpath"),
        ("bead%zzpath", "/bead%25zzpath"),
        ("bead[path]%", "/bead%5Bpath%5D%25"),
        ("//bead", "//bead"),
        ("beadé\"path", "/bead%C3%A9%22path"),
        ("a/../bead\\x", "/bead/x"),
        ("bead?x#y", "/bead%3Fx%23y"),
    ];
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();

    for (pathname, target) in written {
        let client = client();
        let connecting = client.connect(&WebSocketTransportClientConnectOptions {
            pathname: Some(pathname.to_owned()),
            ..to(port)
        });
        let (mut socket, _) = patience(PATIENCE, listener.accept())
            .await
            .unwrap()
            .unwrap();
        let head = head_of(&mut socket).await;
        let line = String::from_utf8_lossy(&head)
            .lines()
            .next()
            .unwrap_or_default()
            .to_owned();

        drop(socket);
        drop(settled(connecting).await);
        assert_eq!(line, format!("GET {target} HTTP/1.1"), "{pathname:?}");
        client.inner.drop_all();
    }
}

// spec 15.40 and 13.4: its credential provider, which its attempt asks first, never asked
#[tokio::test]
async fn refuses_a_pathname_whose_path_holds_00_at_its_connect_after_its_host_and_before_anything_moves()
 {
    let server = hearing(None).await;
    let asked = Arc::new(AtomicUsize::new(0));

    for (pathname, words) in [
        (
            "bead\u{0}path",
            "the pathname \"bead\\u0000path\" writes a path that holds %00, which no Bead server takes",
        ),
        (
            "bead%00path",
            "the pathname \"bead%00path\" writes a path that holds %00, which no Bead server takes",
        ),
    ] {
        let client = client();
        let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
            pathname: Some(pathname.to_owned()),
            credential: Some(counting(&asked).into()),
            ..to(server.port)
        }))
        .await;

        assert!(
            matches!(&refused, Err(TransportError::Connect(error)) if error.message() == words),
            "{pathname:?}: {refused:?}"
        );
        assert!(
            is_state(&client, ReadyState::Uninitialized),
            "{pathname:?}: as it was"
        );
        assert!(!client.is_secure(), "{pathname:?}: not secure");
        assert_eq!(asked.load(Ordering::SeqCst), 0, "{pathname:?}: none asked");
        client.inner.drop_all();
    }

    // * its host refused first, before its credential's own checks, and before its provider is
    // asked
    let client = client();
    let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
        pathname: Some("bead%00path".to_owned()),
        credential: Some(counting(&asked).into()),
        ..WebSocketTransportClientConnectOptions::new("foo.123", server.port)
    }))
    .await;

    assert!(
        matches!(&refused, Err(TransportError::Connect(error)) if error.message() == NO_HOST),
        "{refused:?}"
    );
    assert!(is_state(&client, ReadyState::Uninitialized), "as it was");
    assert_eq!(asked.load(Ordering::SeqCst), 0, "none asked");
    client.inner.drop_all();
}

// spec 13.4, 15.15: the host is judged before the path, in the host's words and with no cause
#[tokio::test]
async fn refuses_a_host_outside_a_host_name_before_judging_its_path() {
    for (host, pathname) in [
        ("a{b.localhost", None),
        (r#"a"b.localhost"#, Some("bead%00path")),
    ] {
        let client = client();
        let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
            pathname: pathname.map(str::to_owned),
            ..WebSocketTransportClientConnectOptions::new(host, 8_080)
        }))
        .await;

        assert!(
            matches!(&refused, Err(TransportError::Connect(error)) if error.message() == NO_HOST && Error::source(error).is_none()),
            "{host:?}: {refused:?}"
        );
        assert!(is_state(&client, ReadyState::Uninitialized), "{host:?}");
        client.inner.drop_all();
    }
}

// spec 13.4, 15.15: its credential provider, which its attempt asks first, never asked; read once
// each refusal returns, with no wait, since the refusal is the bound
#[tokio::test]
async fn refuses_each_connect_target_refusal_of_the_vectors_before_anything_moves_its_state_its_security_and_its_target_as_they_were()
 {
    let asked = Arc::new(AtomicUsize::new(0));
    let entries: Vec<vectors::ConnectTargetRefusalVector> =
        vectors::of("connectTargetRefusals").expect("the connect target refusals");

    assert!(!entries.is_empty(), "a group of entries");

    for vector in entries
        .into_iter()
        .filter(|vector| !is_excused(vector.differs.as_deref().unwrap_or_default()))
    {
        let name = vector.name.as_str();
        let port = vector
            .port
            .as_u64()
            .and_then(|port| u16::try_from(port).ok())
            .expect("a port a u16 holds: a row excuses every other");
        let client = client();
        let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
            credential: Some(counting(&asked).into()),
            ..WebSocketTransportClientConnectOptions::new(vector.host.as_str(), port)
        }))
        .await;

        let matches = match (vector.refused.as_str(), &refused) {
            ("host", Err(TransportError::Connect(error))) => {
                error.message() == NO_HOST && Error::source(error).is_none()
            }
            ("port", Err(TransportError::Refused(error))) => {
                error.to_string() == "a connect's port is a whole number from 1 to 65535, not 0"
            }
            _ => false,
        };
        assert!(matches, "{name}: {refused:?}");
        assert!(
            is_state(&client, ReadyState::Uninitialized),
            "{name}: as it was"
        );
        assert!(!client.is_secure(), "{name}: not secure");
        assert_eq!(asked.load(Ordering::SeqCst), 0, "{name}: none asked");
        assert!(
            matches!(&client.reconnect(&TransportClientReconnectOptions::default()), Err(TransportError::Refused(error)) if error.to_string() == "the transport client was never connected"),
            "{name}: no target a reconnection replays"
        );
        client.inner.drop_all();
    }
}

// spec 15.15
#[tokio::test]
async fn refuses_a_connect_whose_signal_has_already_ended_before_anything_moves_its_state_its_security_and_its_target_as_they_were()
 {
    let client = client();
    let signal = CancellationToken::new();
    signal.cancel();

    assert!(!client.is_secure());
    let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
        signal: Some(signal.clone()),
        ..WebSocketTransportClientConnectOptions::new("127.0.0.1", 8_080)
    }))
    .await;

    assert!(
        matches!(&refused, Err(TransportError::Cancelled { .. })),
        "{refused:?}"
    );
    assert!(
        matches!(&client.reconnect(&TransportClientReconnectOptions {
            signal: Some(signal),
            ..TransportClientReconnectOptions::default()
        }), Err(TransportError::Refused(error)) if error.to_string() == "the transport client was never connected"),
        "no target a reconnection replays"
    );
    assert_eq!(
        (client.ready_state(), client.is_secure()),
        (ReadyState::Uninitialized, false)
    );
    client.dispose().await.expect("disposed");
}

// spec 15.2, 15.15
#[tokio::test]
async fn refuses_a_list_of_subprotocols_that_is_not_tokens_no_two_alike_at_its_connect_after_its_path_and_before_its_credential_naming_nothing_of_it_and_before_anything_moves()
 {
    let asked = Arc::new(AtomicUsize::new(0));
    let lists: Vec<vectors::SubprotocolListVector> =
        vectors::of("subprotocolLists").expect("the subprotocol lists");

    for list in lists.into_iter().filter(|entry| !entry.taken) {
        let client = client();
        let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
            credential: Some(counting(&asked).into()),
            protocols: Some(list.protocols),
            ..to(8_080)
        }))
        .await;

        assert!(
            matches!(refused, Err(TransportError::Refused(ref error)) if error.to_string() == SUBPROTOCOL_REFUSAL && Error::source(error).is_none()),
            "{}: {refused:?}",
            list.name
        );
        assert_eq!(
            client.ready_state(),
            ReadyState::Uninitialized,
            "{}",
            list.name
        );
        assert_eq!(asked.load(Ordering::SeqCst), 0, "{}", list.name);
        client.inner.drop_all();
    }
}

// spec 15.15
#[tokio::test]
async fn refuses_what_a_connect_is_given_in_15_15s_order_the_first_that_fails() {
    const IN_THE_CLEAR: &str = "a credential never crosses off the machine in the clear: connect over wss, or to a host on the loopback";
    const HOLDING_00: &str =
        "the pathname \"bead%00path\" writes a path that holds %00, which no Bead server takes";
    let asked = Arc::new(AtomicUsize::new(0));
    let out_of_bounds = hold("a connect's timeout", Duration::ZERO)
        .expect_err("a timeout out of bounds")
        .to_string();
    let to = WebSocketTransportClientConnectOptions::new;

    for (given, words) in [
        // its timeout before its port
        (
            WebSocketTransportClientConnectOptions {
                timeout: Some(Duration::ZERO),
                ..to("x y", 0)
            },
            out_of_bounds.as_str(),
        ),
        // its port before its host
        (
            to("x y", 0),
            "a connect's port is a whole number from 1 to 65535, not 0",
        ),
        // its host before its path
        (
            WebSocketTransportClientConnectOptions {
                pathname: Some("bead%00path".to_owned()),
                ..to("x y", 8_080)
            },
            NO_HOST,
        ),
        // its path before its subprotocols
        (
            WebSocketTransportClientConnectOptions {
                pathname: Some("bead%00path".to_owned()),
                protocols: Some(vec!["a b".to_owned()]),
                credential: Some(BEARER.into()),
                ..to("evil.example", 8_080)
            },
            HOLDING_00,
        ),
        // its subprotocols before its credential
        (
            WebSocketTransportClientConnectOptions {
                protocols: Some(vec!["a b".to_owned()]),
                credential: Some(format!(" {BEARER}").into()),
                ..to("evil.example", 8_080)
            },
            SUBPROTOCOL_REFUSAL,
        ),
        // its host before its credential, which a host refused leaves unjudged
        (
            WebSocketTransportClientConnectOptions {
                credential: Some(BEARER.into()),
                ..to("x y", 8_080)
            },
            NO_HOST,
        ),
        // a credential that is no field value before a credential in the clear
        (
            WebSocketTransportClientConnectOptions {
                credential: Some(format!(" {BEARER}").into()),
                ..to("evil.example", 8_080)
            },
            NO_FIELD_VALUE,
        ),
        // a credential in the clear, judged on the host it read
        (
            WebSocketTransportClientConnectOptions {
                credential: Some(counting(&asked).into()),
                ..to("evil.example", 8_080)
            },
            IN_THE_CLEAR,
        ),
    ] {
        let client = client();
        let refused = settled(client.connect(&given)).await;

        assert_eq!(
            (
                refused.map_err(|error| error.to_string()),
                is_state(&client, ReadyState::Uninitialized)
            ),
            (Err(words.to_owned()), true),
            "{words}"
        );
        client.inner.drop_all();
    }

    assert_eq!(asked.load(Ordering::SeqCst), 0, "none asked");
}

// http::Uri's length bound, 65,534 octets: its credential provider never asked
#[tokio::test]
async fn refuses_a_path_past_its_uri_bound_at_its_connect_naming_its_length() {
    let server = hearing(None).await;
    let asked = Arc::new(AtomicUsize::new(0));
    let client = client();
    let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
        pathname: Some(core::iter::repeat_n('a', 65_600).collect()),
        credential: Some(counting(&asked).into()),
        ..to(server.port)
    }))
    .await;

    assert!(
        matches!(&refused, Err(TransportError::Connect(error)) if error.message() == "127.0.0.1 and a path of 65601 octets make no URL"),
        "{refused:?}"
    );
    assert!(is_state(&client, ReadyState::Uninitialized), "as it was");
    assert!(!client.is_secure(), "not secure");
    assert_eq!(asked.load(Ordering::SeqCst), 0, "none asked");
    client.inner.drop_all();
}

// spec 15.15
// docs/support.md
#[tokio::test]
async fn dials_a_port_that_fetch_blocks_as_its_platform_does() {
    let listener = blocked_port_listener().await.unwrap();
    let client = client();
    let connecting = client.connect(&to(listener.local_addr().unwrap().port()));

    // reached: its peer closes the socket at once
    drop(
        patience(PATIENCE, listener.accept())
            .await
            .unwrap()
            .unwrap(),
    );
    drop(listener);
    assert!(
        matches!(settled(connecting).await, Err(TransportError::Connect(_))),
        "no answer came"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn resolves_when_connecting_to_a_valid_endpoint() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();

    assert!(is_state(&client, ReadyState::Open), "open");
    client.inner.drop_all();
}

// spec 15.2
#[tokio::test]
async fn writes_no_origin_on_its_upgrade() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();

    // a page's browser writes its own, which the server judges; the client, none
    assert!(
        server.heard.lock().unwrap()[0]
            .headers()
            .get("origin")
            .is_none(),
        "no Origin"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn offers_no_extension_in_its_upgrade_permessage_deflate_among_them() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();

    assert!(
        server.heard.lock().unwrap()[0]
            .headers()
            .get("sec-websocket-extensions")
            .is_none(),
        "no extension offered"
    );
    client.inner.drop_all();
}

// the twin of `WebSocketTransportClientTests`' own
#[tokio::test]
async fn fails_a_101_that_names_an_extension_it_never_offered() {
    let mut held = holding().await;
    let client = client();
    let connecting = client.connect(&to(held.port));
    let mut socket = held.next().await;
    let asked = String::from_utf8(head_of(&mut socket).await).unwrap();
    let key = asked
        .lines()
        .find_map(|line| {
            line.split_once(':')
                .filter(|(name, _)| name.eq_ignore_ascii_case("sec-websocket-key"))
                .map(|(_, key)| key.trim().to_owned())
        })
        .unwrap();
    let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());

    socket
        .write_all(
            format!(
                "HTTP/1.1 101 Switching Protocols
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Accept: {accept}
Sec-WebSocket-Extensions: permessage-deflate

"
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    let refused = settled(connecting).await;

    assert!(
        matches!(&refused, Err(TransportError::Connect(error)) if error.to_string().contains("extension never offered")),
        "{refused:?}"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
    assert!(ends(&mut socket).await, "its socket let go");
    held.stop.cancel();
}

// spec 15.2; WHATWG WebSockets §2.2: the twin of `WebSocketTransportClientTests`' own
#[tokio::test]
async fn fails_its_connect_on_a_101_that_names_none_of_the_subprotocols_it_offered() {
    let mut held = holding().await;
    let client = client();
    let connecting = client.connect(&WebSocketTransportClientConnectOptions {
        protocols: Some(vec!["chat".to_owned(), "bead".to_owned()]),
        ..to(held.port)
    });
    let mut socket = held.next().await;
    let asked = String::from_utf8(head_of(&mut socket).await).unwrap();
    let field = |wanted: &str| {
        asked.lines().find_map(|line| {
            line.split_once(':')
                .filter(|(name, _)| name.eq_ignore_ascii_case(wanted))
                .map(|(_, value)| value.trim().to_owned())
        })
    };
    let accept =
        tungstenite::handshake::derive_accept_key(field("sec-websocket-key").unwrap().as_bytes());

    assert_eq!(
        field("sec-websocket-protocol"),
        Some("chat, bead".to_owned()),
        "offered"
    );
    socket
        .write_all(
            format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    let refused = settled(connecting).await;

    assert!(
        matches!(&refused, Err(TransportError::Connect(_))),
        "{refused:?}"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
    assert!(ends(&mut socket).await, "its socket let go");
    held.stop.cancel();
}

// a connect offering the subprotocols given, answered 101 with the fields given beside its accept:
// what it settled to, the client closed and its socket let go once it failed
async fn answered_101(offered: Option<Vec<String>>, fields: &str) -> Result<(), TransportError> {
    let mut held = holding().await;
    let client = client();
    let connecting = client.connect(&WebSocketTransportClientConnectOptions {
        protocols: offered,
        ..to(held.port)
    });
    let mut socket = held.next().await;
    let asked = String::from_utf8(head_of(&mut socket).await).unwrap();
    let key = asked
        .lines()
        .find_map(|line| {
            line.split_once(':')
                .filter(|(name, _)| name.eq_ignore_ascii_case("sec-websocket-key"))
                .map(|(_, key)| key.trim().to_owned())
        })
        .unwrap();
    let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());

    socket
        .write_all(
            format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n{fields}\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    let outcome = settled(connecting).await;

    if outcome.is_err() {
        assert!(is_state(&client, ReadyState::Closed), "closed");
        assert!(ends(&mut socket).await, "its socket let go");
    }

    client.inner.drop_all();
    held.stop.cancel();
    outcome
}

// spec 15.2; RFC 6455 §4.1, §4.3, §11.3.4: one field line, equal to an offer byte for byte; the twin
// of `WebSocketTransportClientTests`' own
#[tokio::test]
async fn fails_its_connect_on_a_101_whose_subprotocol_is_not_one_line_equal_to_an_offer_bead_bead_twice_or_bead_then_chat()
 {
    for fields in [
        "Sec-WebSocket-Protocol: BEAD\r\n",
        "Sec-WebSocket-Protocol: bead\r\nSec-WebSocket-Protocol: bead\r\n",
        "Sec-WebSocket-Protocol: bead\r\nSec-WebSocket-Protocol: chat\r\n",
    ] {
        let refused = answered_101(Some(vec!["bead".to_owned()]), fields).await;

        assert!(
            matches!(&refused, Err(TransportError::Connect(_))),
            "{fields}: {refused:?}"
        );
    }
}

// spec 15.2: a client that offered none takes no field, an empty one included; the twin of
// `WebSocketTransportClientTests`' own
#[tokio::test]
async fn fails_its_connect_on_a_101_that_carries_a_subprotocol_field_an_empty_one_when_it_offered_none()
 {
    let refused = answered_101(None, "Sec-WebSocket-Protocol: \r\n").await;

    assert!(
        matches!(&refused, Err(TransportError::Connect(_))),
        "{refused:?}"
    );
}

// ! tungstenite matches `Connection` whole against `Upgrade`, where RFC 6455 §4.1 and RFC 9110 §7.6.1
// read a list of tokens: a 101 that lists another is refused, as .NET's client and the global
// WebSocket refuse it and `ws` opens on it, a row of docs/support.md
#[tokio::test]
async fn fails_a_101_whose_connection_lists_upgrade_among_other_tokens() {
    let mut held = holding().await;
    let client = client();
    let connecting = client.connect(&to(held.port));
    let mut socket = held.next().await;
    let asked = String::from_utf8(head_of(&mut socket).await).unwrap();
    let key = asked
        .lines()
        .find_map(|line| {
            line.split_once(':')
                .filter(|(name, _)| name.eq_ignore_ascii_case("sec-websocket-key"))
                .map(|(_, key)| key.trim().to_owned())
        })
        .unwrap();
    let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());

    socket
        .write_all(
            format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    let refused = settled(connecting).await;

    assert!(
        matches!(&refused, Err(TransportError::Connect(error)) if error.to_string().contains("Connection")),
        "{refused:?}"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
    assert!(ends(&mut socket).await, "its socket let go");
    held.stop.cancel();
}

async fn compares_a_refused_connect_and_its_retry() {
    let client = client();
    let closed = closed_port().unwrap();
    let refused = settled(client.connect(&to(closed.port()))).await;

    assert!(
        matches!(refused, Err(TransportError::Connect(_))),
        "{refused:?}"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
    let server = hearing(None).await;
    settled(client.connect(&to(server.port))).await.unwrap();
    assert_eq!(
        client.ready_state(),
        ReadyState::Open,
        "the same client opens again"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn keeps_the_error_the_implementation_reported_as_the_connect_error_cause() {
    let client = client();
    let closed = closed_port().unwrap();
    let refused = settled(client.connect(&to(closed.port()))).await;
    let Err(TransportError::Connect(error)) = &refused else {
        panic!("a connect error: {refused:?}");
    };
    let cause = error
        .source()
        .and_then(|cause| cause.downcast_ref::<io::Error>())
        .map(io::Error::kind);

    // the system's error, as ws reports it
    assert_eq!(
        cause,
        Some(io::ErrorKind::ConnectionRefused),
        "the system's"
    );

    // * and says it, where the system told why no socket opened
    let said = error.source().map_or_else(String::new, ToString::to_string);

    assert!(
        !said.is_empty() && error.to_string().contains(&said),
        "{error}: {said}"
    );
}

#[tokio::test]
async fn rejects_with_a_programmer_error_when_connecting_twice() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();

    let refused = settled(client.connect(&to(server.port))).await;

    assert!(
        matches!(&refused, Err(TransportError::Refused(error)) if error.to_string() == "the transport client is already open"),
        "{refused:?}"
    );
    assert!(is_state(&client, ReadyState::Open), "still open");
    client.inner.drop_all();
}

#[tokio::test]
async fn rejects_a_second_connect_while_the_first_is_connecting_opening_one_socket_only() {
    let server = hearing(None).await;
    let client = client();
    let first = client.connect(&to(server.port));
    let second = settled(client.connect(&to(server.port))).await;

    assert!(
        matches!(second, Err(TransportError::Refused(_))),
        "{second:?}"
    );
    settled(first).await.unwrap();
    assert!(is_state(&client, ReadyState::Open), "open");
    assert_eq!(server.accepted.load(Ordering::SeqCst), 1, "one socket");
    client.inner.drop_all();
}

// spec 15.15
async fn compares_a_timed_out_handshake() {
    let mut held = holding().await;
    // its timeout on the test clock, which alone moves it
    let clock = stepping();
    let client = stepping_client(&clock);
    let connecting = client.connect(&WebSocketTransportClientConnectOptions {
        timeout: Some(Duration::from_millis(100)),
        ..to(held.port)
    });
    // its handshake held at the server
    let mut socket = held.next().await;
    let request_head = head_of(&mut socket).await;
    assert!(
        request_head.ends_with(b"\r\n\r\n"),
        "the whole upgrade request"
    );

    clock.advance(Duration::from_millis(100)).await;

    let refused = settled(connecting).await;

    assert!(
        is_timed_out(&refused, Duration::from_millis(100)),
        "{refused:?}"
    );
    assert_eq!(
        refused.expect_err("timed out").to_string(),
        "timed out after 100ms"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
    // the socket closes on its own, with the server still holding its handshake
    assert!(ends(&mut socket).await, "dropped");
}

async fn compares_an_infinite_handshake() {
    let mut held = holding().await;
    let clock = stepping();
    let client = stepping_client(&clock);
    let signal = CancellationToken::new();
    let mut connecting = pin!(client.connect(&WebSocketTransportClientConnectOptions {
        timeout: Some(NEVER),
        signal: Some(signal.clone()),
        ..to(held.port)
    }));
    let _socket = held.next().await;

    // a day, where the 30 seconds a timeout left at its default would have passed: no timer
    // armed, and still connecting
    clock.advance(Duration::from_hours(24)).await;

    assert_eq!(
        (client.ready_state(), clock.dues()),
        (ReadyState::Connecting, vec![]),
        "connecting, nothing armed"
    );

    assert!(
        poll_fn(|context| Poll::Ready(connecting.as_mut().poll(context)))
            .await
            .is_pending(),
        "its future remains pending after the whole day"
    );
    signal.cancel();

    assert!(
        is_cancelled(&patience(PATIENCE, connecting).await.unwrap()),
        "cancelled"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

// spec 15.15
#[tokio::test]
async fn rejects_with_a_cancel_error_closed_when_its_signal_aborts_during_the_handshake() {
    let mut held = holding().await;
    let client = client();
    let signal = CancellationToken::new();

    // one cancelled already refuses the connect before anything moves
    signal.cancel();

    assert!(
        is_cancelled(
            &settled(client.connect(&WebSocketTransportClientConnectOptions {
                signal: Some(signal),
                ..to(held.port)
            }))
            .await
        ),
        "cancelled already"
    );
    assert!(
        is_state(&client, ReadyState::Uninitialized),
        "nothing moved"
    );

    let signal = CancellationToken::new();
    let connecting = client.connect(&WebSocketTransportClientConnectOptions {
        signal: Some(signal.clone()),
        timeout: Some(NEVER),
        ..to(held.port)
    });
    let mut socket = held.next().await;

    signal.cancel();

    assert!(is_cancelled(&settled(connecting).await), "cancelled");
    assert!(is_state(&client, ReadyState::Closed), "closed");
    assert!(ends(&mut socket).await, "its socket dropped");
}

// spec 15.15
async fn compares_disposal_during_a_handshake(ending: ClientTeardown) {
    for timeout in [None, Some(NEVER)] {
        let mut held = holding().await;
        let client = client();
        let connecting = client.connect(&WebSocketTransportClientConnectOptions {
            timeout,
            ..to(held.port)
        });
        let mut socket = held.next().await;
        let request_head = head_of(&mut socket).await;
        assert!(
            request_head.ends_with(b"\r\n\r\n"),
            "the whole unanswered upgrade"
        );

        ending.finish(&client).await;

        assert!(is_disposed(&settled(connecting).await), "disposed");
        assert!(is_state(&client, ReadyState::Closed), "closed");
        assert!(ends(&mut socket).await, "its socket dropped");
    }
}

#[tokio::test]
async fn passes_the_protocols_to_the_handshake() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&WebSocketTransportClientConnectOptions {
        protocols: Some(vec!["echo".to_owned()]),
        ..to(server.port)
    }))
    .await
    .unwrap();

    assert_eq!(
        server.heard.lock().unwrap()[0]
            .headers()
            .get(SEC_WEBSOCKET_PROTOCOL)
            .map(|offered| offered.to_str().unwrap().to_owned()),
        Some("echo".to_owned()),
        "offered"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn requests_the_path_its_pathname_names() {
    let server = hearing(None).await;

    let pathnames = [(Some("rpc"), "/rpc"), (Some("/rpc"), "/rpc"), (None, "/")];

    for (pathname, _) in pathnames {
        let client = client();

        settled(client.connect(&WebSocketTransportClientConnectOptions {
            pathname: pathname.map(str::to_owned),
            ..to(server.port)
        }))
        .await
        .unwrap();
        client.inner.drop_all();
    }

    assert_eq!(
        server
            .heard
            .lock()
            .unwrap()
            .iter()
            .map(|request| request.uri().path().to_owned())
            .collect::<Vec<_>>(),
        pathnames.map(|(_, expected)| expected),
        "each path"
    );
}

#[tokio::test]
async fn asks_for_wss_when_secured() {
    let client = client();
    let closed = closed_port().unwrap();
    let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
        secured: Some(true),
        ..to(closed.port())
    }))
    .await;

    assert!(
        matches!(refused, Err(TransportError::Connect(_))),
        "{refused:?}"
    );

    // its first byte a TLS handshake record's (RFC 8446 §5.1), never an HTTP request's
    let mut held = holding().await;
    let signal = CancellationToken::new();
    let connecting = client.connect(&WebSocketTransportClientConnectOptions {
        secured: Some(true),
        signal: Some(signal.clone()),
        ..to(held.port)
    });
    let mut socket = held.next().await;
    let mut hello = [0_u8; 1];

    patience(PATIENCE, socket.read_exact(&mut hello))
        .await
        .unwrap()
        .unwrap();
    signal.cancel();

    assert_eq!(hello, [0x16], "a ClientHello");
    assert!(is_cancelled(&settled(connecting).await), "cancelled");

    // a round trip over TLS, with a peer that trusts its own certificate and serves the upgrade
    // under it, HTTP/1.1 asked for by ALPN
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (taken, mut upgraded) = mpsc::unbounded_channel();
    let alpn: Arc<Mutex<Option<Vec<u8>>>> = Arc::default();
    let chosen = Arc::clone(&alpn);
    let mut config = rustls::ServerConfig::clone(&crate::testing::tls::server_config().unwrap());

    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];

    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));

    spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let secured = acceptor.accept(socket).await.unwrap();

        *chosen.lock().unwrap() = secured.get_ref().1.alpn_protocol().map(<[u8]>::to_vec);

        if let Ok(stream) = tokio_tungstenite::accept_async(secured).await {
            taken.send(peer_of(stream)).ok();
        }
    });

    let secured = client_of(&WebSocketTransportClientOptions {
        client_config: Some(crate::testing::tls::client_config().unwrap()),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&secured);

    settled(secured.connect(&WebSocketTransportClientConnectOptions {
        secured: Some(true),
        ..to(port)
    }))
    .await
    .unwrap();

    let mut peer = patience(PATIENCE, upgraded.recv()).await.unwrap().unwrap();

    secured.send(binary(b"hello")).unwrap();
    assert_eq!(
        peer.next().await,
        Some(Message::Binary(Bytes::from_static(b"hello"))),
        "sent over TLS"
    );
    peer.send(Message::Binary(Bytes::from_static(b"again")));
    patience(PATIENCE, async {
        while recorder.messages().is_empty() {
            crate::testing::rest(Duration::from_millis(2)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        (
            recorder.messages(),
            alpn.lock().unwrap().clone(),
            secured.is_secure()
        ),
        (
            vec![Bytes::from_static(b"again")],
            Some(b"http/1.1".to_vec()),
            true
        ),
        "heard over TLS, HTTP/1.1 its protocol"
    );
    secured.inner.drop_all();
}

#[tokio::test]
async fn brackets_an_ipv6_literal_host() {
    let server = hearing(None).await;

    for host in [LOOPBACK, "localhost"] {
        let client = client();

        settled(client.connect(&WebSocketTransportClientConnectOptions::new(
            host,
            server.port,
        )))
        .await
        .unwrap();
        client.inner.drop_all();
    }

    assert_eq!(
        server
            .heard
            .lock()
            .unwrap()
            .iter()
            .map(|request| request.headers()["host"].to_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        [
            format!("127.0.0.1:{}", server.port),
            format!("localhost:{}", server.port)
        ],
        "each Host as given"
    );

    if !has_ipv6_loopback().await {
        return;
    }

    // a server on the IPv6 loopback, reached by its address bare or bracketed, its Host bracketed
    let server = hearing_on((IpAddr::V6(Ipv6Addr::LOCALHOST), None)).await;
    let port = server.port;

    for host in ["::1", "[::1]"] {
        let client = client();

        settled(client.connect(&WebSocketTransportClientConnectOptions::new(host, port)))
            .await
            .unwrap();

        assert!(is_state(&client, ReadyState::Open), "open by {host}");
        client.inner.drop_all();
    }

    assert_eq!(
        server
            .heard
            .lock()
            .unwrap()
            .iter()
            .map(|request| request.headers()["host"].to_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        [format!("[::1]:{port}"), format!("[::1]:{port}")],
        "bracketed"
    );
}

// ── What it carries ──────────────────────────────────────────────────────────────────────────

// spec 15.15
#[tokio::test]
async fn bounds_an_unresponsive_websocket_handshake_by_cancellation_timeout_and_disposal() {
    for ending in ENDINGS {
        let mut held = holding().await;
        let clock = stepping();
        let client = stepping_client(&clock);
        let signal = CancellationToken::new();
        let connecting = client.connect(&ending_target(held.port, &signal));
        let mut socket = held.next().await;

        end(
            ending,
            &Ends {
                client: &client,
                clock: &clock,
                signal: &signal,
            },
        )
        .await;

        assert!(
            is_ended_by(ending, &settled(connecting).await),
            "{ending:?}"
        );
        assert!(is_state(&client, ReadyState::Closed), "closed: {ending:?}");
        assert!(ends(&mut socket).await, "dropped: {ending:?}");
    }
}

// spec 15.2: on threads of their own, the provider is asked outside the application's call to
// connect, which a mark of that call's own thread shows
#[tokio::test(flavor = "multi_thread")]
async fn asks_its_credential_provider_outside_the_call_to_connect_before_the_connect_settles() {
    thread_local! {
        // whether the application's call to connect runs on this thread
        static IS_CALLING: Cell<bool> = const { Cell::new(false) };
    }

    let server = hearing(None).await;
    let client = client();
    let asked: Arc<Mutex<Vec<bool>>> = Arc::default();
    let asking = Arc::clone(&asked);

    IS_CALLING.set(true);

    let connecting = client.connect(&WebSocketTransportClientConnectOptions {
        credential: Some(
            (move |_signal| {
                locked(&asking).push(IS_CALLING.get());

                async { Ok(BEARER.to_owned()) }
            })
            .into(),
        ),
        ..to(server.port)
    });

    IS_CALLING.set(false);
    settled(connecting).await.unwrap();

    // read once the connect settled: a provider not asked yet would pass a read before it
    assert_eq!(*locked(&asked), [false], "asked once, outside");
    assert!(is_state(&client, ReadyState::Open), "open");
    client.inner.drop_all();
}

#[test]
fn prints_no_credential_nor_its_provider() {
    let given = WebSocketTransportClientConnectOptions {
        credential: Some(BEARER.into()),
        ..WebSocketTransportClientConnectOptions::new(LOOPBACK, 8080)
    };
    let shown = format!("{given:?}");

    assert!(
        !shown.contains(BEARER),
        "its credential is not printed: {shown}"
    );
    assert!(
        shown.contains("credential: Some(Value)"),
        "that it was given one is visible: {shown}"
    );

    let asked = WebSocketTransportClientConnectOptions {
        credential: Some((|_signal| async { Ok(BEARER.to_owned()) }).into()),
        ..given
    };

    assert!(
        format!("{asked:?}").contains("credential: Some(Provider)"),
        "that a provider hands it is visible"
    );
}

// spec 15.15
#[tokio::test]
async fn writes_no_credential_that_settles_in_the_turn_its_client_is_disposed() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);
    let disposing = client.clone();
    let refused = settled(
        client.connect(&WebSocketTransportClientConnectOptions {
            credential: Some(
                (move |_signal| {
                    disposing.inner.drop_all();

                    async { Ok(BEARER.to_owned()) }
                })
                .into(),
            ),
            ..to(server.port)
        }),
    )
    .await;

    assert!(is_disposed(&refused), "{refused:?}");

    // a round trip lets an upgrade built in the ending turn reach the server
    let probe = self::client();

    settled(probe.connect(&to(server.port))).await.unwrap();
    probe.inner.drop_all();

    assert_eq!(server.heard.lock().unwrap().len(), 1, "the probe's alone");
    assert!(is_state(&client, ReadyState::Closed), "closed");
    assert!(!client.carries(BEARER), "carries none");
    assert!(recorder.messages().is_empty(), "no message");
}

// spec 15.15
#[tokio::test]
async fn writes_no_credential_that_settles_in_the_turn_its_attempt_ends() {
    let server = hearing(None).await;

    for ending in ENDINGS {
        let clock = stepping();
        let client = stepping_client(&clock);
        let signal = CancellationToken::new();
        let entered = Arc::new(Notify::new());
        let (answer, answered) = oneshot::channel::<String>();
        let answered = Arc::new(Mutex::new(Some(answered)));
        let entering = Arc::clone(&entered);
        let connecting = client.connect(&WebSocketTransportClientConnectOptions {
            credential: Some(
                (move |_signal| {
                    entering.notify_one();

                    let answered = answered.lock().unwrap().take();

                    async move {
                        match answered {
                            Some(answered) => answered.await.map_err(CredentialProviderError::from),
                            None => Err("called twice".into()),
                        }
                    }
                })
                .into(),
            ),
            ..ending_target(server.port, &signal)
        });

        patience(PATIENCE, entered.notified()).await.unwrap();
        end(
            ending,
            &Ends {
                client: &client,
                clock: &clock,
                signal: &signal,
            },
        )
        .await;
        answer.send(BEARER.to_owned()).ok();

        assert!(
            is_ended_by(ending, &settled(connecting).await),
            "{ending:?}"
        );

        for _ in 0..8 {
            yield_now().await;
        }

        assert_eq!(server.accepted.load(Ordering::SeqCst), 0, "no socket");
        assert!(is_state(&client, ReadyState::Closed), "closed");
        assert!(!client.carries(BEARER), "carries none");
    }
}

// a provider whose first call waits for its answer, and says when it was entered and what signal
// it was given; each later call hands `later` at once
struct Waiting {
    calls: Arc<AtomicUsize>,
    entered: mpsc::UnboundedReceiver<CancellationToken>,
    answer: Option<oneshot::Sender<Result<String, CredentialProviderError>>>,
    provider: CredentialProvider,
}

fn waiting(later: &'static str) -> Waiting {
    let calls = Arc::new(AtomicUsize::new(0));
    let (entering, entered) = mpsc::unbounded_channel();
    let (answer, answered) = oneshot::channel::<Result<String, CredentialProviderError>>();
    let answered = Arc::new(Mutex::new(Some(answered)));
    let counting = Arc::clone(&calls);
    let provider: CredentialProvider = Arc::new(move |signal: CancellationToken| {
        let call = counting.fetch_add(1, Ordering::SeqCst);

        entering.send(signal).ok();

        let answered = (call == 0)
            .then(|| answered.lock().unwrap().take())
            .flatten();

        Box::pin(async move {
            match answered {
                Some(answered) => answered.await.unwrap_or_else(|_| Err("dropped".into())),
                None => Ok(later.to_owned()),
            }
        })
    });

    Waiting {
        calls,
        entered,
        answer: Some(answer),
        provider,
    }
}

impl Waiting {
    async fn entered(&mut self) -> CancellationToken {
        patience(PATIENCE, self.entered.recv())
            .await
            .unwrap()
            .unwrap()
    }

    fn answer(&mut self, answer: Result<String, CredentialProviderError>) {
        if let Some(answering) = self.answer.take() {
            answering.send(answer).ok();
        }
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

// a late answer: a value, or a failure
fn late(is_value: bool, value: &str) -> Result<String, CredentialProviderError> {
    if is_value {
        Ok(value.to_owned())
    } else {
        Err("late provider failure".into())
    }
}

// spec 15.15
#[tokio::test]
async fn bounds_a_pending_credential_provider_by_cancellation_timeout_and_disposal() {
    let server = hearing(None).await;

    for ending in ENDINGS {
        for is_value in [true, false] {
            let clock = stepping();
            let client = stepping_client(&clock);
            let signal = CancellationToken::new();
            let mut provider = waiting(BEARER);
            let connecting = client.connect(&WebSocketTransportClientConnectOptions {
                credential: Some(Arc::clone(&provider.provider).into()),
                ..ending_target(server.port, &signal)
            });
            let provider_signal = provider.entered().await;

            end(
                ending,
                &Ends {
                    client: &client,
                    clock: &clock,
                    signal: &signal,
                },
            )
            .await;

            assert!(
                is_ended_by(ending, &settled(connecting).await),
                "{ending:?}"
            );
            assert!(is_state(&client, ReadyState::Closed), "closed");
            assert!(!client.carries(BEARER), "carries none");

            provider.answer(late(is_value, BEARER));
            patience(PATIENCE, provider_signal.cancelled())
                .await
                .unwrap();

            for _ in 0..8 {
                yield_now().await;
            }

            assert_eq!(server.accepted.load(Ordering::SeqCst), 0, "no socket");
        }
    }
}

// spec 15.2, spec 15.15
#[tokio::test]
async fn asks_another_provider_while_an_earlier_source_stays_pending_and_holds_only_its_own_later_attempts()
 {
    for is_value in [true, false] {
        let server = hearing(None).await;
        let clock = stepping();
        let client = stepping_client(&clock);
        let mut provider = waiting("Bearer renewed");
        let signal = CancellationToken::new();
        let other_calls = Arc::new(AtomicUsize::new(0));
        let counting = Arc::clone(&other_calls);
        let first = client.connect(&WebSocketTransportClientConnectOptions {
            credential: Some(Arc::clone(&provider.provider).into()),
            signal: Some(signal.clone()),
            ..to(server.port)
        });

        provider.entered().await;
        signal.cancel();

        assert!(is_cancelled(&settled(first).await), "cancelled");

        settled(
            client.connect(&WebSocketTransportClientConnectOptions {
                credential: Some(
                    (move |_signal| {
                        counting.fetch_add(1, Ordering::SeqCst);

                        async { Ok(BEARER.to_owned()) }
                    })
                    .into(),
                ),
                ..to(server.port)
            }),
        )
        .await
        .unwrap();

        assert_eq!(
            (other_calls.load(Ordering::SeqCst), provider.calls()),
            (1, 1),
            "the other asked at once"
        );
        assert!(is_state(&client, ReadyState::Open), "open");
        assert!(client.carries(BEARER), "the other's");
        client.inner.drop_all();

        let held = client.connect(&WebSocketTransportClientConnectOptions {
            credential: Some(Arc::clone(&provider.provider).into()),
            timeout: Some(Duration::from_millis(100)),
            ..to(server.port)
        });

        clock.advance(Duration::from_millis(100)).await;

        assert!(
            is_timed_out(&settled(held).await, Duration::from_millis(100)),
            "timed out waiting"
        );
        assert!(is_state(&client, ReadyState::Closed), "closed");
        assert_eq!(provider.calls(), 1, "not called anew");

        provider.answer(late(is_value, "Bearer abandoned"));
        settled(client.connect(&WebSocketTransportClientConnectOptions {
            credential: Some(Arc::clone(&provider.provider).into()),
            ..to(server.port)
        }))
        .await
        .unwrap();

        assert_eq!(
            (provider.calls(), other_calls.load(Ordering::SeqCst)),
            (2, 1),
            "called anew once settled"
        );
        assert!(is_state(&client, ReadyState::Open), "open");
        assert_eq!(
            [
                client.carries("Bearer renewed"),
                client.carries("Bearer abandoned"),
                client.carries(BEARER)
            ],
            [true, false, false],
            "the renewed one alone"
        );
        client.inner.drop_all();
    }
}

// spec 15.2
#[tokio::test]
async fn waits_for_an_abandoned_provider_call_to_settle_before_invoking_the_provider_anew() {
    for is_value in [true, false] {
        for is_next_value in [true, false] {
            let server = hearing(None).await;
            let client = client();
            let signal = CancellationToken::new();
            let calls = Arc::new(AtomicUsize::new(0));
            let settled_first = Arc::new(AtomicBool::new(false));
            let (entering, mut entered) = mpsc::unbounded_channel::<CancellationToken>();
            let (answer, answered) = oneshot::channel::<Result<String, CredentialProviderError>>();
            let (renew, renewed) = oneshot::channel::<Result<String, CredentialProviderError>>();
            let answers = Arc::new(Mutex::new((Some(answered), Some(renewed))));
            let (counting, settling) = (Arc::clone(&calls), Arc::clone(&settled_first));
            let provider: CredentialProvider = Arc::new(move |signal: CancellationToken| {
                let call = counting.fetch_add(1, Ordering::SeqCst);
                let settling = Arc::clone(&settling);
                let is_settled = settling.load(Ordering::SeqCst);

                entering.send(signal.clone()).ok();

                let mut held = answers.lock().unwrap();
                let waited = if call == 0 {
                    held.0.take()
                } else {
                    held.1.take()
                };

                drop(held);

                Box::pin(async move {
                    // * the second call comes once the first settled, its own signal live
                    if call > 0 && (!is_settled || signal.is_cancelled()) {
                        return Err("called anew too soon".into());
                    }

                    let value = match waited {
                        Some(waited) => waited.await.unwrap_or_else(|_| Err("dropped".into())),
                        None => Err("no answer".into()),
                    };

                    if call == 0 {
                        settling.store(true, Ordering::SeqCst);
                    }

                    if signal.is_cancelled() {
                        return Err("aborted".into());
                    }

                    value
                })
            });
            let first = client.connect(&WebSocketTransportClientConnectOptions {
                credential: Some(Arc::clone(&provider).into()),
                signal: Some(signal.clone()),
                ..to(server.port)
            });
            let first_signal = patience(PATIENCE, entered.recv()).await.unwrap().unwrap();

            signal.cancel();

            assert!(is_cancelled(&settled(first).await), "cancelled");

            let second = client.connect(&WebSocketTransportClientConnectOptions {
                credential: Some(Arc::clone(&provider).into()),
                ..to(server.port)
            });

            patience(PATIENCE, first_signal.cancelled()).await.unwrap();

            assert_eq!(calls.load(Ordering::SeqCst), 1, "not called anew yet");
            assert!(!settled_first.load(Ordering::SeqCst), "the first pending");
            assert!(is_state(&client, ReadyState::Connecting), "connecting");

            answer.send(late(is_value, "Bearer abandoned")).ok();

            let second_signal = patience(PATIENCE, entered.recv()).await.unwrap().unwrap();

            assert_eq!(calls.load(Ordering::SeqCst), 2, "called anew");
            assert!(!second_signal.is_cancelled(), "its own signal live");
            assert!(is_state(&client, ReadyState::Connecting), "connecting");

            if is_next_value {
                renew.send(Ok(BEARER.to_owned())).ok();
                settled(second).await.unwrap();

                assert!(is_state(&client, ReadyState::Open), "open");
                assert_eq!(
                    [client.carries(BEARER), client.carries("Bearer abandoned")],
                    [true, false],
                    "the renewed one"
                );
            } else {
                renew.send(Err("renewed provider failure".into())).ok();

                let failed = settled(second).await;

                assert!(
                    matches!(&failed, Err(TransportError::Connect(error)) if error.message() == "the credential provider failed"),
                    "{failed:?}"
                );
                assert_eq!(
                    source_of(&failed).as_deref(),
                    Some("renewed provider failure"),
                    "its cause"
                );
                assert!(is_state(&client, ReadyState::Closed), "closed");
            }

            assert_eq!(calls.load(Ordering::SeqCst), 2, "twice in all");
            client.inner.drop_all();
        }
    }
}

// spec 15.2, 15.15
#[tokio::test]
async fn bounds_the_wait_for_an_abandoned_provider_call_by_cancellation_timeout_and_disposal() {
    for ending in ENDINGS {
        for is_value in [true, false] {
            let server = hearing(None).await;
            let clock = stepping();
            let client = stepping_client(&clock);
            let mut provider = waiting(BEARER);
            let cancelling = CancellationToken::new();
            let first = client.connect(&WebSocketTransportClientConnectOptions {
                credential: Some(Arc::clone(&provider.provider).into()),
                signal: Some(cancelling.clone()),
                ..to(server.port)
            });
            let first_signal = provider.entered().await;

            cancelling.cancel();

            assert!(is_cancelled(&settled(first).await), "cancelled");
            patience(PATIENCE, first_signal.cancelled()).await.unwrap();

            let signal = CancellationToken::new();
            let second = client.connect(&WebSocketTransportClientConnectOptions {
                credential: Some(Arc::clone(&provider.provider).into()),
                ..ending_target(server.port, &signal)
            });

            assert!(is_state(&client, ReadyState::Connecting), "connecting");
            assert_eq!(provider.calls(), 1, "waiting on the first");

            end(
                ending,
                &Ends {
                    client: &client,
                    clock: &clock,
                    signal: &signal,
                },
            )
            .await;

            assert!(is_ended_by(ending, &settled(second).await), "{ending:?}");
            assert!(is_state(&client, ReadyState::Closed), "closed");

            provider.answer(late(is_value, BEARER));
            settled(client.connect(&to(server.port))).await.unwrap();

            assert!(is_state(&client, ReadyState::Open), "open");
            assert!(!client.carries(BEARER), "carries none");
            assert_eq!(provider.calls(), 1, "never called anew");
            client.inner.drop_all();
        }
    }
}

#[tokio::test]
async fn treats_a_provider_own_cancellation_as_its_failure_while_the_attempt_stays_live() {
    let client = client();
    let failed = settled(client.connect(&WebSocketTransportClientConnectOptions {
        credential: Some((|_signal| async { Err("provider cancelled".into()) }).into()),
        ..to(8_080)
    }))
    .await;

    assert!(
        matches!(&failed, Err(TransportError::Connect(error)) if error.message() == "the credential provider failed"),
        "{failed:?}"
    );
    assert_eq!(
        source_of(&failed).as_deref(),
        Some("provider cancelled"),
        "its cause"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

#[tokio::test]
async fn carries_no_credential_its_upgrade_did_not_carry_and_is_secure_under_wss_or_to_a_loopback_host_judged_by_the_url_it_was_given()
 {
    // the judgement made from what a connect was given, its socket given up at once
    async fn judged_of(target: &WebSocketTransportClientConnectOptions) -> [bool; 2] {
        let client = client();
        let connecting = client.connect(target);

        client.inner.drop_all();
        drop(settled(connecting).await);

        [client.carries(BEARER), client.is_secure()]
    }

    let unstarted = client();

    assert_eq!(
        [unstarted.carries(BEARER), unstarted.is_secure()],
        [false, false],
        "none before a connect"
    );

    let mut judged = Vec::new();

    for (host, secured, port) in [
        ("bead.example", true, 8_080),
        ("localhost", false, 8_080),
        (LOOPBACK, false, 8_080),
        ("::1", false, 8_080),
        ("bead.example", false, 8_080),
        ("192.0.2.1", false, 8_080),
        ("192.0.2.1", true, 8_080),
        ("192.0.2.1", false, 80),
        ("192.0.2.1", true, 443),
    ] {
        judged.push(
            judged_of(&WebSocketTransportClientConnectOptions {
                secured: Some(secured),
                ..WebSocketTransportClientConnectOptions::new(host, port)
            })
            .await,
        );
    }

    assert_eq!(
        judged,
        [
            [false, true],
            [false, true],
            [false, true],
            [false, true],
            [false, false],
            [false, false],
            [false, true],
            [false, false],
            [false, true],
        ],
        "each judged by what it was given"
    );

    let server = hearing(None).await;
    let connected = client();

    settled(connected.connect(&to(server.port))).await.unwrap();

    assert_eq!(
        [connected.carries(BEARER), connected.is_secure()],
        [false, true],
        "connected on the loopback"
    );
    connected.inner.drop_all();
}

// spec 15.1 and 15.2
#[tokio::test]
async fn writes_the_credential_it_is_given_on_its_upgrade_and_carries_those_bytes_alone() {
    let server = hearing(None).await;
    let client = client();

    assert!(!client.carries(BEARER), "none before");

    settled(client.connect(&WebSocketTransportClientConnectOptions {
        credential: Some(BEARER.into()),
        ..to(server.port)
    }))
    .await
    .unwrap();

    // its Authorization, one line, as given
    assert_eq!(server.authorizations(), [vec![BEARER.to_owned()]], "heard");

    let mut upgraded = server.next_upgraded().await;

    client
        .send(TransportMessage {
            data: Bytes::from_static(b"hello"),
            credential: Some(BEARER.into()),
            ..TransportMessage::default()
        })
        .unwrap();

    assert_eq!(
        upgraded.next().await,
        Some(Message::Binary(Bytes::from_static(b"hello"))),
        "the envelope alone, binary"
    );
    // those bytes alone, none a byte off, longer or shorter, nor trimmed of what a field cannot
    // hold
    assert!(client.carries(BEARER), "carried");
    assert_eq!(
        [
            "Bearer mF_9.B5f-4.1JqN",
            &format!("{BEARER}x"),
            BEARER.strip_suffix('M').unwrap(),
            &format!(" {BEARER}"),
            "",
            "Bearer mF_9.B5f-4.1Jq?",
        ]
        .map(|other| client.carries(other)),
        [false; 6],
        "no other"
    );

    client.inner.drop_all();

    assert!(!client.carries(BEARER), "none once gone");

    // none on an upgrade given none, an empty one among them
    for given in [None, Some(String::new())] {
        let bare = self::client();

        settled(bare.connect(&WebSocketTransportClientConnectOptions {
            credential: given.map(Into::into),
            ..to(server.port)
        }))
        .await
        .unwrap();

        assert_eq!(
            [bare.carries(""), bare.carries(BEARER)],
            [false, false],
            "carries none"
        );
        bare.inner.drop_all();
    }

    assert_eq!(
        server.authorizations(),
        [vec![BEARER.to_owned()], vec![], vec![]],
        "none written but the one given"
    );
}

// spec 15.15
#[tokio::test]
async fn opens_no_connection_when_its_credential_provider_settles_after_cancellation() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);
    let mut provider = waiting(BEARER);
    let signal = CancellationToken::new();
    let connecting = client.connect(&WebSocketTransportClientConnectOptions {
        credential: Some(Arc::clone(&provider.provider).into()),
        signal: Some(signal.clone()),
        ..to(server.port)
    });
    let provider_signal = provider.entered().await;

    signal.cancel();

    assert!(is_cancelled(&settled(connecting).await), "cancelled");
    patience(PATIENCE, provider_signal.cancelled())
        .await
        .unwrap();
    provider.answer(Ok(BEARER.to_owned()));

    // * past the provider's continuation: a cancelled attempt never opens its socket
    for _ in 0..8 {
        yield_now().await;
    }

    assert!(is_state(&client, ReadyState::Closed), "closed");
    assert!(!client.carries(BEARER), "carries none");
    assert_eq!(server.accepted.load(Ordering::SeqCst), 0, "no socket");
    assert_eq!(
        (recorder.errors(), recorder.closes()),
        (vec![], vec![]),
        "nothing told"
    );
}

// spec 15.6
#[tokio::test]
async fn fails_its_connect_on_a_redirect_answered_to_its_upgrade_naming_its_status() {
    // to a server that would take the upgrade: followed, the connect would open there
    let taking = hearing(None).await;
    let redirect: &'static str = Box::leak(
        format!(
            "HTTP/1.1 302 Found\r\nLocation: ws://{LOOPBACK}:{}/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            taking.port
        )
        .into_boxed_str(),
    );
    let redirecting = hearing(Some(redirect)).await;
    let client = client();
    let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
        credential: Some(BEARER.into()),
        ..to(redirecting.port)
    }))
    .await;

    assert!(
        matches!(&refused, Err(TransportError::Connect(error)) if error.message() == "the server refused the upgrade: 302"),
        "{refused:?}"
    );
    assert_eq!(
        [
            is_state(&client, ReadyState::Closed),
            client.carries(BEARER)
        ],
        [true, false],
        "closed, carrying none"
    );
    assert!(taking.heard.lock().unwrap().is_empty(), "never followed");
}

// ── An upgrade refused ───────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn names_the_status_and_the_reason_of_an_upgrade_refused() {
    for (refusal, message) in [
        (
            FORBIDDEN,
            "the server refused the upgrade: 403 host-refused",
        ),
        (BAD_GATEWAY, "the server refused the upgrade: 502"),
    ] {
        let refusing = hearing(Some(refusal)).await;
        let client = client();
        let refused = settled(client.connect(&to(refusing.port))).await;

        assert!(
            matches!(&refused, Err(TransportError::Connect(error)) if error.message() == message),
            "{refused:?}"
        );
        assert!(is_state(&client, ReadyState::Closed), "closed");
    }
}

// ── By a name ────────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn connects_by_a_name_to_a_server_that_listens_on_one_loopback_family_alone_whichever_it_is()
{
    let mut addresses = vec![LOOPBACK];

    if has_ipv6_loopback().await {
        addresses.push("::1");
    }

    for address in addresses {
        let server = WebSocketTransportServer::new(&WebSocketTransportServerOptions {
            close_timeout: Some(Duration::from_millis(100)),
            ..WebSocketTransportServerOptions::default()
        })
        .unwrap();
        let held = patience(
            PATIENCE,
            started_alone_on(|options| server.start(options), address),
        )
        .await
        .unwrap()
        .unwrap();
        let client = client();
        let began = Instant::now();

        settled(client.connect(&WebSocketTransportClientConnectOptions::new(
            "localhost",
            held.port(),
        )))
        .await
        .unwrap();

        // the families raced, as RFC 8305 asks: no wait on the one that is refused
        assert_eq!(
            (
                address,
                client.ready_state(),
                began.elapsed() < Duration::from_millis(1_500)
            ),
            (address, ReadyState::Open, true),
            "raced"
        );
        client.inner.drop_all();
        patience(PATIENCE, server.stop()).await.unwrap().unwrap();
    }
}

// a client whose resolver answers 192.0.2.7 and records each name it is asked
fn resolving_client(asked: &Arc<Mutex<Vec<String>>>) -> WebSocketTransportClient {
    let runtime = platform::socket_runtime_of(None, "a test's client").unwrap();
    let platform: SharedClock = Arc::new(platform_clock().unwrap());

    WebSocketTransportClient::resolving(
        (runtime, platform),
        Some(crate::net::racing::recording(asked)),
        &WebSocketTransportClientOptions::default(),
    )
    .unwrap()
}

// spec 13.4.2
#[tokio::test]
async fn reaches_a_localhost_name_on_the_loopback_whatever_the_platforms_resolver_answers() {
    let server = hearing(None).await;
    let asked: Arc<Mutex<Vec<String>>> = Arc::default();
    let client = resolving_client(&asked);

    settled(client.connect(&WebSocketTransportClientConnectOptions::new(
        "bead-probe.localhost",
        server.port,
    )))
    .await
    .unwrap();

    assert_eq!(
        server.heard.lock().unwrap()[0]
            .headers()
            .get("host")
            .and_then(|host| host.to_str().ok())
            .map(str::to_owned),
        Some(format!("bead-probe.localhost:{}", server.port)),
        "its name kept"
    );
    assert_eq!(*asked.lock().unwrap(), Vec::<String>::new(), "none asked");
    client.inner.drop_all();
}

// spec 13.4.2
#[tokio::test]
async fn says_that_a_localhost_name_it_could_not_connect_went_to_the_loopback_no_resolver_asked() {
    let asked: Arc<Mutex<Vec<String>>> = Arc::default();
    let client = resolving_client(&asked);
    let closed = closed_port().unwrap();
    let failed = settled(client.connect(&WebSocketTransportClientConnectOptions::new(
        "bead-probe.localhost",
        closed.port(),
    )))
    .await;

    assert!(
        matches!(&failed, Err(TransportError::Connect(error)) if error.message().contains("no resolver asked")),
        "{failed:?}"
    );
    assert_eq!(*asked.lock().unwrap(), Vec::<String>::new(), "none asked");
}

// spec 13.4; UTS #46, whose first step maps an ASCII letter to its lower case
#[tokio::test]
async fn judges_dials_names_and_hands_on_the_host_it_read_xn_ls8h_localhost_as_xn_ls8h_localhost_on_the_loopback()
 {
    const WRITTEN: &str = "XN--LS8H.LOCALHOST";
    const READ: &str = "xn--ls8h.localhost";
    let server = hearing(None).await;
    let closed = closed_port().unwrap();
    let asked: Arc<Mutex<Vec<String>>> = Arc::default();

    // * judged on the loopback, so its credential goes, and dialed there by its localhost name,
    // asking no resolver; its URL handed on as it was read
    let client = resolving_client(&asked);

    settled(client.connect(&WebSocketTransportClientConnectOptions {
        credential: Some(BEARER.into()),
        ..WebSocketTransportClientConnectOptions::new(WRITTEN, server.port)
    }))
    .await
    .unwrap();

    let opened = (client.is_secure(), client.carries(BEARER));

    client.inner.drop_all();

    // * named as it was read where every attempt failed
    let failing = resolving_client(&asked);
    let failed = settled(
        failing.connect(&WebSocketTransportClientConnectOptions::new(
            WRITTEN,
            closed.port(),
        )),
    )
    .await;
    let sentence =
        format!("{READ} names the loopback: connected to 127.0.0.1 and ::1, no resolver asked");
    let upgrade = server
        .heard
        .lock()
        .unwrap()
        .iter()
        .map(|request| {
            ["host", "authorization"].map(|field| {
                request
                    .headers()
                    .get(field)
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned)
            })
        })
        .collect::<Vec<_>>();

    assert_eq!(opened, (true, true), "secure, its credential carried");
    assert_eq!(
        upgrade,
        [[
            Some(format!("{READ}:{}", server.port)),
            Some(BEARER.to_owned())
        ]],
        "its upgrade's Host as read"
    );
    assert!(
        matches!(&failed, Err(TransportError::Connect(error)) if error.message().contains(&sentence)),
        "{failed:?}"
    );
    assert_eq!(*asked.lock().unwrap(), Vec::<String>::new(), "none asked");
    failing.inner.drop_all();
}

// spec 13.4.2
#[tokio::test]
async fn connects_a_host_written_127_0_0_1_or_127_1_to_the_loopback_asking_no_resolver_and_names_it_127_0_0_1()
 {
    for host in ["127.0.0.1.", "127.1"] {
        let server = hearing(None).await;
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let client = resolving_client(&asked);

        settled(client.connect(&WebSocketTransportClientConnectOptions::new(
            host,
            server.port,
        )))
        .await
        .unwrap();

        assert_eq!(
            server.heard.lock().unwrap()[0]
                .headers()
                .get("host")
                .and_then(|named| named.to_str().ok())
                .map(str::to_owned),
            Some(format!("127.0.0.1:{}", server.port)),
            "{host}: named 127.0.0.1"
        );
        assert_eq!(
            *asked.lock().unwrap(),
            Vec::<String>::new(),
            "{host}: none asked"
        );
        client.inner.drop_all();
    }
}

// ── A raw server ─────────────────────────────────────────────────────────────────────────────

/// A server that completes each upgrade by hand and hands the test its socket, raw: what goes
/// after its 101 is the test's to write, and so is its end.
struct Raw {
    port: u16,
    upgraded: mpsc::UnboundedReceiver<TcpStream>,
    stop: CancellationToken,
}

impl Drop for Raw {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

impl Raw {
    // the next socket it upgraded, its 101 written
    async fn next(&mut self) -> TcpStream {
        patience(PATIENCE, self.upgraded.recv())
            .await
            .unwrap()
            .unwrap()
    }
}

async fn raw() -> Raw {
    raw_writing(Vec::new()).await
}

// a raw server that writes `after` with each 101, in one write, which its client reads in one read
async fn raw_writing(after: Vec<u8>) -> Raw {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (take, upgraded) = mpsc::unbounded_channel();
    let stop = CancellationToken::new();
    let stopping = stop.clone();

    spawn(async move {
        while let Some(Ok((mut socket, _))) = first_value(&stopping, listener.accept()).await {
            let head = String::from_utf8(head_of(&mut socket).await).unwrap();
            let key = head
                .split("\r\n")
                .find_map(|line| {
                    line.split_once(':')
                        .filter(|(name, _)| name.eq_ignore_ascii_case("sec-websocket-key"))
                        .map(|(_, key)| key.trim().to_owned())
                })
                .unwrap_or_default();
            let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
            let mut written = format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
            )
            .into_bytes();

            written.extend_from_slice(&after);
            socket.write_all(&written).await.unwrap();
            take.send(socket).ok();
        }
    });

    Raw {
        port,
        upgraded,
        stop,
    }
}

// a frame as a server writes it, unmasked, whole: its opcode, then its payload, up to 64 KiB
fn frame_of(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = vec![0x80 | opcode];

    if let Ok(short) = u8::try_from(payload.len())
        && short < 126
    {
        frame.push(short);
    } else {
        frame.push(126);
        frame.extend_from_slice(&u16::try_from(payload.len()).unwrap().to_be_bytes());
    }

    frame.extend_from_slice(payload);
    frame
}

// a frame of an opcode RFC 6455 reserves, which fails the connection that reads it (§5.2)
fn reserved_frame() -> Vec<u8> {
    frame_of(0x3, &[0x78])
}

// a close of `code`, as a server sends one
fn close_frame(code: u16) -> Vec<u8> {
    frame_of(0x8, &code.to_be_bytes())
}

// the next frame a client sent, its payload unmasked: its opcode and its payload; none once the
// socket ended
async fn frame_from(socket: &mut TcpStream) -> Option<(u8, Vec<u8>)> {
    let mut head = [0_u8; 2];

    socket.read_exact(&mut head).await.ok()?;

    let length = match head[1] & 0x7f {
        126 => {
            let mut extended = [0_u8; 2];

            socket.read_exact(&mut extended).await.ok()?;
            usize::from(u16::from_be_bytes(extended))
        }
        127 => {
            let mut extended = [0_u8; 8];

            socket.read_exact(&mut extended).await.ok()?;
            usize::try_from(u64::from_be_bytes(extended)).ok()?
        }
        short => usize::from(short),
    };
    let mut mask = [0_u8; 4];
    let mut payload = vec![0_u8; length];

    socket.read_exact(&mut mask).await.ok()?;
    socket.read_exact(&mut payload).await.ok()?;

    for (index, byte) in payload.iter_mut().enumerate() {
        *byte ^= mask[index % 4];
    }

    Some((head[0] & 0x0f, payload))
}

// the code of a close a client sent, once it came, each other frame read past; none once the
// socket ended
async fn close_code_from(socket: &mut TcpStream) -> Option<u16> {
    patience(PATIENCE, async {
        loop {
            let (opcode, payload) = frame_from(socket).await?;

            if opcode == 0x8 {
                return Some(u16::from_be_bytes([
                    payload.first().copied().unwrap_or(0),
                    payload.get(1).copied().unwrap_or(0),
                ]));
            }
        }
    })
    .await
    .expect("a close within patience")
}

// what a client tells, in order: each error's message, then its close
fn told_of(recorder: &Recorder) -> Vec<String> {
    let told = recorder.told.lock().unwrap();
    let mut said: Vec<String> = told
        .errors
        .iter()
        .map(|error| format!("error: {error}"))
        .collect();

    said.extend(
        told.closes
            .iter()
            .map(|(was_clean, is_quick)| format!("close: {was_clean} {is_quick}")),
    );
    said
}

async fn closes_within(recorder: &Recorder, count: usize) -> Vec<(bool, bool)> {
    patience(PATIENCE, async {
        loop {
            let changed = recorder.changed.notified();
            let closes = recorder.closes();

            if closes.len() >= count {
                return closes;
            }

            changed.await;
        }
    })
    .await
    .expect("the closes within patience")
}

async fn messages_within(recorder: &Recorder, count: usize) -> Vec<Bytes> {
    patience(PATIENCE, async {
        loop {
            let changed = recorder.changed.notified();
            let messages = recorder.messages();

            if messages.len() >= count {
                return messages;
            }

            changed.await;
        }
    })
    .await
    .expect("the messages within patience")
}

// waits until the heartbeat of `client`'s open connection has the echo of its ping read
async fn answered(client: &WebSocketTransportClient) {
    patience(PATIENCE, async {
        while !client
            .inner
            .state
            .lock()
            .unwrap()
            .current
            .as_ref()
            .is_some_and(|open| open.heartbeat.is_answered())
        {
            yield_now().await;
        }
    })
    .await
    .expect("its ping answered within patience");
}

// a client whose timers that bound its socket run on `platform`, a test's clock
fn on_platform(
    platform: &Arc<SteppingClock>,
    options: &WebSocketTransportClientOptions,
) -> WebSocketTransportClient {
    let runtime = platform::socket_runtime_of(None, "a test's client").unwrap();

    WebSocketTransportClient::on_platform((runtime, Arc::<SteppingClock>::clone(platform)), options)
        .unwrap()
}

async fn disconnected(client: &WebSocketTransportClient) -> Result<(), TransportError> {
    let disconnecting = client.disconnect(&TransportClientDisconnectOptions::default())?;

    patience(PATIENCE, disconnecting)
        .await
        .expect("the close within patience");

    Ok(())
}

async fn reconnected(
    client: &WebSocketTransportClient,
    options: &TransportClientReconnectOptions,
) -> Result<(), TransportError> {
    let reconnecting = client.reconnect(options)?;

    patience(PATIENCE, reconnecting)
        .await
        .expect("the reconnection within patience")
}

fn reconnecting_by((delay, maximum_attempts): (Duration, u32)) -> TransportClientReconnectOptions {
    TransportClientReconnectOptions {
        delay: Some(crate::TransportClientReconnectDelay::Fixed(delay)),
        maximum_attempts: Some(maximum_attempts),
        ..TransportClientReconnectOptions::default()
    }
}

fn binary(bytes: &'static [u8]) -> TransportMessage {
    TransportMessage {
        data: Bytes::from_static(bytes),
        ..TransportMessage::default()
    }
}

// ── Its connect, alongside a reconnection or a close ─────────────────────────────────────────

#[tokio::test]
async fn rejects_a_connect_while_reconnecting() {
    let server = hearing(None).await;
    let client = client();
    let signal = CancellationToken::new();

    settled(client.connect(&to(server.port))).await.unwrap();
    disconnected(&client).await.unwrap();

    let reconnecting = client
        .reconnect(&TransportClientReconnectOptions {
            signal: Some(signal.clone()),
            ..reconnecting_by((Duration::from_mins(1), 5))
        })
        .unwrap();
    let refused = settled(client.connect(&to(server.port))).await;

    assert!(
        matches!(&refused, Err(TransportError::Refused(error)) if error.to_string() == "the transport client is already reconnecting"),
        "{refused:?}"
    );

    signal.cancel();

    let cancelled = patience(PATIENCE, reconnecting).await.unwrap();

    assert!(
        matches!(&cancelled, Err(TransportError::Cancelled { message, .. }) if message == RECONNECTION_CANCELLED),
        "{cancelled:?}"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn rejects_a_connect_while_a_disconnect_is_pending() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();

    let _upgraded = server.next_upgraded().await;
    let disconnecting = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();
    let refused = settled(client.connect(&to(server.port))).await;

    assert!(
        matches!(&refused, Err(TransportError::Refused(error)) if error.to_string() == "the transport client is already closing"),
        "{refused:?}"
    );
    client.inner.drop_all();
    patience(PATIENCE, disconnecting).await.unwrap();
}

// ── Its send ─────────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn delivers_binary_as_bytes() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut upgraded = server.next_upgraded().await;

    client.send(binary(b"hello")).unwrap();

    assert_eq!(
        upgraded.next().await,
        Some(Message::Binary(Bytes::from_static(b"hello"))),
        "binary"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn carries_no_credential_the_envelope_alone_goes() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut upgraded = server.next_upgraded().await;

    client
        .send(TransportMessage {
            credential: Some(BEARER.into()),
            ..binary(b"hello")
        })
        .unwrap();

    assert_eq!(
        upgraded.next().await,
        Some(Message::Binary(Bytes::from_static(b"hello"))),
        "the envelope alone"
    );
    client.inner.drop_all();
}

// debugging 9.7
#[tokio::test]
async fn rejects_with_a_disconnect_error_after_disconnecting() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();
    disconnected(&client).await.unwrap();

    let refused = client.send(binary(b"HelloWorld"));

    assert!(
        matches!(&refused, Err(RouterError::Disconnected(reason)) if reason == "the transport client is closed, not open"),
        "{refused:?}"
    );
}

#[tokio::test]
async fn delivers_a_fragmented_message_whole_then_the_next_message_separately() {
    let mut server = raw().await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;
    // its first two bytes a frame that does not end the message, its third the continuation
    let mut frames = vec![0x02, 2, 1, 2];

    frames.extend(frame_of(0x0, &[3]));
    frames.extend(frame_of(0x2, &[4]));
    socket.write_all(&frames).await.unwrap();

    assert_eq!(
        messages_within(&recorder, 2).await,
        [Bytes::from_static(&[1, 2, 3]), Bytes::from_static(&[4])],
        "whole, then the next"
    );
    client.inner.drop_all();
}

// ── Its "message" event ──────────────────────────────────────────────────────────────────────

// spec 15.2
async fn compares_incoming_text_and_binary() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let upgraded = server.next_upgraded().await;

    upgraded.send(Message::text("text"));
    upgraded.send(Message::Binary(Bytes::from_static(b"binary")));

    // * each handed on whole, a text one marked so: its router judges it, its transport reports
    // nothing of it (spec 15.2)
    assert_eq!(
        messages_within(&recorder, 2).await,
        [Bytes::from_static(b"text"), Bytes::from_static(b"binary")],
        "both, in order"
    );
    assert_eq!(recorder.texts(), [true, false], "the text one marked");
    assert!(recorder.errors().is_empty(), "nothing reported");
    client.inner.drop_all();
}

#[tokio::test]
async fn echoes_a_round_trip() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut upgraded = server.next_upgraded().await;

    client.send(binary(b"ping")).unwrap();

    let echoed = upgraded.next().await.unwrap();

    upgraded.send(echoed);

    assert_eq!(
        messages_within(&recorder, 1).await,
        [Bytes::from_static(b"ping")],
        "echoed"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn hears_the_next_message_after_a_message_listener_throws_the_throw_reported() {
    struct Throwing(AtomicBool);

    impl ClientListener for Throwing {
        fn on_message(&self, _message: TransportMessage) {
            assert!(
                self.0.swap(true, Ordering::SeqCst),
                "a message listener that throws"
            );
        }
    }

    let server = hearing(None).await;
    let client = client();

    client.listen(Arc::new(Throwing(AtomicBool::new(false))));

    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let upgraded = server.next_upgraded().await;

    for byte in [&[1_u8][..], &[2]] {
        upgraded.send(Message::Binary(Bytes::copy_from_slice(byte)));
    }

    assert_eq!(
        messages_within(&recorder, 2).await,
        [Bytes::from_static(&[1]), Bytes::from_static(&[2])],
        "both heard"
    );
    assert_eq!(recorder.errors().len(), 1, "the throw reported once");
    assert!(
        recorder.errors()[0].contains("a message listener that throws"),
        "{:?}",
        recorder.errors()
    );
    assert!(is_state(&client, ReadyState::Open), "open");
    client.inner.drop_all();
}

#[tokio::test]
async fn emits_no_message_once_a_disconnect_has_begun() {
    let mut server = raw().await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;

    socket.write_all(&frame_of(0x2, b"early")).await.unwrap();
    messages_within(&recorder, 1).await;

    let disconnecting = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();

    // what comes once its close went out, then its server's answer
    assert_eq!(close_code_from(&mut socket).await, Some(1000), "its close");
    socket.write_all(&frame_of(0x2, b"late")).await.unwrap();
    socket.write_all(&close_frame(1000)).await.unwrap();
    patience(PATIENCE, disconnecting).await.unwrap();

    assert_eq!(
        recorder.messages(),
        [Bytes::from_static(b"early")],
        "the early one alone"
    );
}

// ── Its disconnect ───────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn resolves_when_disconnecting() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();
    disconnected(&client).await.unwrap();

    assert!(is_state(&client, ReadyState::Closed), "closed");
}

#[tokio::test]
async fn rejects_with_a_ready_state_error_before_connecting() {
    assert!(
        matches!(
            disconnected(&client()).await,
            Err(TransportError::ReadyState(_))
        ),
        "refused"
    );
}

#[tokio::test]
async fn rejects_with_a_ready_state_error_on_a_closed_connection() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();
    disconnected(&client).await.unwrap();

    assert!(
        matches!(
            disconnected(&client).await,
            Err(TransportError::ReadyState(_))
        ),
        "refused"
    );
}

#[tokio::test]
async fn emits_close_with_was_clean_true_and_was_quick_false_when_the_client_disconnects() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut upgraded = server.next_upgraded().await;
    let disconnecting = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();
    // its 1000, at the server's end too
    let code = upgraded.close_code().await;

    upgraded.ended().await;
    patience(PATIENCE, disconnecting).await.unwrap();

    assert_eq!(recorder.closes(), [(true, false)], "clean, not quick");
    assert!(is_state(&client, ReadyState::Closed), "closed");
    assert_eq!(code, Some(1000), "1000");
}

async fn compares_a_quick_close() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();
    let reconnecting = Arc::new(Mutex::new(None));
    let waiting = Arc::clone(&reconnecting);
    let owned = client.clone();
    let port = server.port;
    let first = AtomicBool::new(true);
    client.listen(Arc::new(UponClientClose(move || {
        if first.swap(false, Ordering::SeqCst) {
            *locked(&waiting) = Some(owned.connect(&to(port)));
        }
    })));
    patience(
        PATIENCE,
        client
            .disconnect(&TransportClientDisconnectOptions {
                is_clean: Some(true),
                is_quick: Some(true),
            })
            .unwrap(),
    )
    .await
    .unwrap();

    assert!(matches!(
        client.ready_state(),
        ReadyState::Connecting | ReadyState::Open
    ));
    assert_eq!(recorder.closes(), [(true, true)], "clean and quick");
    let refused = settled(client.connect(&to(server.port)))
        .await
        .unwrap_err()
        .to_string();
    assert!(
        [
            "the transport client is already connecting",
            "the transport client is already open"
        ]
        .contains(&refused.as_str()),
        "{refused}"
    );
    let connecting = locked(&reconnecting).take().expect("listener connects");
    settled(connecting).await.unwrap();
    assert_eq!(server.heard.lock().unwrap().len(), 2);
    client.inner.drop_all();

    // This peer reads nothing until the quick close has settled: it cannot answer it.
    let mut held = raw().await;
    let client = self::client();
    let recorder = recorded(&client);
    settled(client.connect(&to(held.port))).await.unwrap();
    let mut socket = held.next().await;
    patience(
        Duration::from_secs(2),
        client
            .disconnect(&TransportClientDisconnectOptions {
                is_quick: Some(true),
                ..TransportClientDisconnectOptions::default()
            })
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(recorder.closes(), [(true, true)]);
    assert_eq!(client.ready_state(), ReadyState::Closed);
    assert_eq!(
        close_code_from(&mut socket).await,
        Some(1001),
        "going away reaches the unread peer"
    );
}

async fn compares_a_server_close() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let upgraded = server.next_upgraded().await;

    upgraded.send(Message::Close(None));

    assert_eq!(
        closes_within(&recorder, 1).await,
        [(false, false)],
        "unclean"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
    assert!(client.send(binary(&[1])).is_err(), "refused");

    // The source uses the transport server's normal close, not only a raw empty close.
    let mut observed = transport_peers().await;
    let client = self::client();
    let recorder = recorded(&client);
    settled(client.connect(&to(observed.port))).await.unwrap();
    let handle = patience(PATIENCE, observed.connections.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        patience(PATIENCE, observed.server.close(&handle))
            .await
            .unwrap(),
        "the held connection closes"
    );
    assert_eq!(closes_within(&recorder, 1).await, [(false, false)]);
    assert_eq!(client.ready_state(), ReadyState::Closed);
    assert!(
        matches!(client.send(binary(&[1])), Err(RouterError::Disconnected(reason)) if reason == "the transport client is closed, not open"),
        "the exact refused send"
    );
    patience(PATIENCE, observed.server.stop())
        .await
        .unwrap()
        .unwrap();
}

async fn compares_disposal_during_a_close(ending: ClientTeardown) {
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        close_timeout: Some(CLOSE_WAIT),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let _socket = server.next().await;
    let disconnecting = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();

    assert!(
        matches!(client.disconnect(&TransportClientDisconnectOptions::default()), Err(TransportError::ReadyState(error)) if error.got() == ReadyState::Closing),
        "a second close is refused while Closing"
    );
    ending.finish(&client).await;
    patience(Duration::from_secs(2), disconnecting)
        .await
        .unwrap();
    // * past its close timeout, and a second beside, so a close its timer would tell is told
    crate::testing::rest(CLOSE_WAIT.saturating_add(Duration::from_secs(1))).await;

    // cut short by the dispose, which tells its close once; a drop tells none
    assert_eq!(
        recorder.closes(),
        if matches!(ending, ClientTeardown::Dispose) {
            vec![(true, false)]
        } else {
            Vec::new()
        }
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
    ending.connects_again(&client, server.port).await;
}

#[tokio::test]
async fn an_explicit_undefined_disconnect_option_falls_back_to_its_default() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();
    patience(
        PATIENCE,
        client
            .disconnect(&TransportClientDisconnectOptions {
                is_clean: None,
                is_quick: None,
            })
            .unwrap(),
    )
    .await
    .unwrap();

    assert_eq!(recorder.closes(), [(true, false)], "its defaults");
}

async fn compares_disposal_before_connecting(ending: ClientTeardown) {
    let client = client();

    ending.finish(&client).await;

    let expected = if matches!(ending, ClientTeardown::Dispose) {
        ReadyState::Closed
    } else {
        ReadyState::Uninitialized
    };
    assert_eq!(client.ready_state(), expected);
    if matches!(ending, ClientTeardown::Dispose) {
        assert_eq!(
            sent_in(client.send(binary(&[1]))),
            "disconnected: the transport client is closed, not open"
        );
        assert_eq!(
            settled(client.connect(&to(1)))
                .await
                .unwrap_err()
                .to_string(),
            "the transport client is disposed"
        );
    }
}

async fn compares_disposal_while_open(ending: ClientTeardown) {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();
    ending.finish(&client).await;

    assert!(is_state(&client, ReadyState::Closed), "closed");
    for bytes in [&b"x"[..], &[1][..]] {
        assert!(
            matches!(client.send(binary(bytes)), Err(RouterError::Disconnected(reason)) if reason == "the transport client is closed, not open"),
            "refused as a disconnection, closed"
        );
    }

    ending.connects_again(&client, server.port).await;
}

#[tokio::test]
async fn a_second_disconnect_rejected_leaves_the_first_for_a_drop_to_settle_with_no_close() {
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        close_timeout: Some(CLOSE_WAIT),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    // the server never answers the first close
    let _socket = server.next().await;
    let first = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();

    assert!(
        matches!(
            disconnected(&client).await,
            Err(TransportError::ReadyState(_))
        ),
        "the second refused"
    );

    client.inner.drop_all();
    patience(PATIENCE, first).await.unwrap();
    // * past its close timeout, and a second beside, so a close its timer would tell is told
    crate::testing::rest(CLOSE_WAIT.saturating_add(Duration::from_secs(1))).await;

    assert!(is_state(&client, ReadyState::Closed), "closed");
    // dropped without a handshake: a drop tells no close, and a dispose tells it
    assert!(recorder.closes().is_empty(), "no close");

    settled(client.connect(&to(server.port))).await.unwrap();

    assert!(is_state(&client, ReadyState::Open), "open again");
    client.inner.drop_all();
}

// ── Its reconnect ────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn says_whether_it_is_open_through_its_connect_its_reconnection_and_its_close() {
    let server = hearing(None).await;
    let client = client();

    assert!(!client.is_open());
    settled(client.connect(&to(server.port))).await.unwrap();
    assert!(client.is_open());
    reconnected(&client, &TransportClientReconnectOptions::default())
        .await
        .unwrap();
    assert!(client.is_open());
    disconnected(&client).await.unwrap();
    assert!(!client.is_open());
}

#[tokio::test]
async fn reconnects_after_a_disconnect() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();
    disconnected(&client).await.unwrap();
    reconnected(&client, &reconnecting_by((Duration::from_millis(10), 1)))
        .await
        .unwrap();

    assert!(is_state(&client, ReadyState::Open), "open");
    client.inner.drop_all();
}

#[tokio::test]
async fn reconnects_though_a_reconnect_listener_throws_the_throw_reported_the_next_listener_told() {
    struct Throwing;

    impl ClientListener for Throwing {
        fn on_reconnect(&self) {
            panic!("a reconnect listener that throws");
        }
    }

    let server = hearing(None).await;
    let client = client();

    client.listen(Arc::new(Throwing));

    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();
    disconnected(&client).await.unwrap();
    reconnected(&client, &reconnecting_by((Duration::from_millis(10), 1)))
        .await
        .unwrap();

    assert!(is_state(&client, ReadyState::Open), "open");
    assert_eq!(
        recorder.told.lock().unwrap().reconnects,
        1,
        "the next one told"
    );
    assert_eq!(recorder.errors().len(), 1, "the throw reported");
    assert!(
        recorder.errors()[0].contains("a reconnect listener that throws"),
        "{:?}",
        recorder.errors()
    );
    client.inner.drop_all();
}

async fn compares_replacing_an_open_connection() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();
    let mut replaced = server.next_upgraded().await;
    reconnected(
        &client,
        &TransportClientReconnectOptions {
            delay: Some(crate::TransportClientReconnectDelay::Fixed(
                Duration::from_millis(10),
            )),
            ..TransportClientReconnectOptions::default()
        },
    )
    .await
    .unwrap();

    assert!(is_state(&client, ReadyState::Open), "open");
    assert!(recorder.closes().is_empty(), "no close");
    replaced.ended().await;
    assert_eq!(
        server.accepted.load(Ordering::SeqCst),
        2,
        "its replacement opened"
    );
    client.inner.drop_all();

    // The source server observes each concrete handle, not only a closed raw socket.
    let mut observed = transport_peers().await;
    let client = client_of(&WebSocketTransportClientOptions::default());
    let recorder = recorded(&client);
    settled(client.connect(&to(observed.port))).await.unwrap();
    let first_handle = patience(PATIENCE, observed.connections.recv())
        .await
        .unwrap()
        .unwrap();
    reconnected(
        &client,
        &TransportClientReconnectOptions {
            delay: Some(crate::TransportClientReconnectDelay::Fixed(
                Duration::from_millis(10),
            )),
            ..TransportClientReconnectOptions::default()
        },
    )
    .await
    .unwrap();
    let replacement = patience(PATIENCE, observed.connections.recv())
        .await
        .unwrap()
        .unwrap();
    let ended = patience(PATIENCE, observed.closes.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(client.ready_state(), ReadyState::Open, "open");
    assert_ne!(first_handle, replacement, "a distinct connection");
    assert_eq!(
        ended.1, first_handle,
        "the exact replaced connection closes at the server"
    );
    assert_eq!(
        observed
            .server
            .clients()
            .into_iter()
            .map(|peer| peer.connection_handle)
            .collect::<Vec<_>>(),
        [replacement],
        "only the replacement is held"
    );
    assert!(
        recorder.closes().is_empty(),
        "no client close event during replacement"
    );
    client.inner.drop_all();
    patience(PATIENCE, observed.server.stop())
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn reconnects_to_the_target_of_the_last_accepted_connect() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();

    let refused = settled(client.connect(&to(server.port.wrapping_add(1)))).await;

    assert!(
        matches!(refused, Err(TransportError::Refused(_))),
        "{refused:?}"
    );

    reconnected(&client, &reconnecting_by((Duration::ZERO, 5)))
        .await
        .unwrap();

    assert!(is_state(&client, ReadyState::Open), "open");
    assert_eq!(server.heard.lock().unwrap().len(), 2, "both to it");
    client.inner.drop_all();
}

#[tokio::test]
async fn rejects_while_a_disconnect_is_pending() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();

    let _upgraded = server.next_upgraded().await;
    let disconnecting = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();
    let refused = client.reconnect(&TransportClientReconnectOptions::default());

    assert!(
        matches!(&refused, Err(TransportError::Refused(error)) if error.to_string() == "the transport client cannot reconnect while closing"),
        "refused"
    );
    client.inner.drop_all();
    patience(PATIENCE, disconnecting).await.unwrap();
}

#[tokio::test]
async fn rejects_while_a_connect_is_pending_and_that_connect_still_opens() {
    let server = hearing(None).await;
    let client = client();

    settled(client.connect(&to(server.port))).await.unwrap();
    disconnected(&client).await.unwrap();

    let connecting = client.connect(&to(server.port));

    assert!(
        matches!(
            client.reconnect(&TransportClientReconnectOptions::default()),
            Err(TransportError::Refused(_))
        ),
        "refused"
    );
    settled(connecting).await.unwrap();
    assert!(is_state(&client, ReadyState::Open), "open");
    client.inner.drop_all();
}

#[tokio::test]
async fn rejects_with_a_reconnect_error_caused_by_a_connect_error_when_the_server_is_gone() {
    let refused = closed_port().unwrap();
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let upgraded = server.next_upgraded().await;

    drop(server);
    drop(upgraded);
    closes_within(&recorder, 1).await;

    // * the failed connect keeps a held destination for every reconnection attempt
    assert!(matches!(
        settled(client.connect(&to(refused.port()))).await,
        Err(TransportError::Connect(_))
    ));

    let failed = reconnected(&client, &reconnecting_by((Duration::from_millis(10), 2))).await;
    let Err(TransportError::Reconnect(error)) = &failed else {
        panic!("a reconnect error: {failed:?}");
    };

    assert!(
        matches!(
            error
                .source()
                .and_then(|cause| cause.downcast_ref::<TransportError>()),
            Some(TransportError::Connect(_))
        ),
        "caused by a connect error"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

// ── Its ready state ──────────────────────────────────────────────────────────────────────────

async fn compares_each_held_ready_state() {
    let mut held = holding().await;
    let client = client();
    assert_eq!(client.ready_state(), ReadyState::Uninitialized, "first");
    let connecting = client.connect(&to(held.port));
    let socket = held.next().await;
    assert_eq!(
        client.ready_state(),
        ReadyState::Connecting,
        "the peer has not answered"
    );
    let mut peer = patience(PATIENCE, tokio_tungstenite::accept_async(socket))
        .await
        .unwrap()
        .unwrap();
    settled(connecting).await.unwrap();
    assert_eq!(client.ready_state(), ReadyState::Open, "open");
    let closing = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();
    assert_eq!(
        client.ready_state(),
        ReadyState::Closing,
        "the peer has not read its close"
    );
    let received = patience(PATIENCE, peer.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        matches!(received, Message::Close(_)),
        "the actual close frame"
    );
    // Tungstenite queues the received close's answer; only this flush lets it go.
    peer.flush().await.unwrap();
    patience(PATIENCE, closing).await.unwrap();
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
}

// ── What it carries, across a reconnection ───────────────────────────────────────────────────

// spec 15.2, 15.15
#[tokio::test]
async fn calls_its_credential_provider_at_each_attempt_a_reconnection_s_included_and_carries_the_bytes_it_handed()
 {
    let server = hearing(None).await;
    let client = client();
    let signals: Arc<Mutex<Vec<CancellationToken>>> = Arc::default();
    let handed = Arc::new(AtomicUsize::new(0));
    let (keeping, counting) = (Arc::clone(&signals), Arc::clone(&handed));

    settled(
        client.connect(&WebSocketTransportClientConnectOptions {
            credential: Some(
                (move |signal: CancellationToken| {
                    keeping.lock().unwrap().push(signal);

                    let call = counting.fetch_add(1, Ordering::SeqCst).saturating_add(1);

                    // * its second call fails: that attempt fails, its failure the cause, and the next
                    // calls it again
                    async move {
                        if call == 2 {
                            return Err("the token store is away".into());
                        }

                        Ok(format!("Bearer token-{call}"))
                    }
                })
                .into(),
            ),
            ..to(server.port)
        }),
    )
    .await
    .unwrap();

    assert_eq!(
        (
            server.authorizations(),
            client.carries("Bearer token-1"),
            handed.load(Ordering::SeqCst)
        ),
        (vec![vec!["Bearer token-1".to_owned()]], true, 1),
        "the first"
    );

    reconnected(&client, &reconnecting_by((Duration::ZERO, 2)))
        .await
        .unwrap();

    // the failed attempt went nowhere: the next one carries what the provider handed it
    assert_eq!(
        (
            server.authorizations(),
            client.carries("Bearer token-1"),
            client.carries("Bearer token-3"),
            handed.load(Ordering::SeqCst)
        ),
        (
            vec![
                vec!["Bearer token-1".to_owned()],
                vec!["Bearer token-3".to_owned()]
            ],
            false,
            true,
            3
        ),
        "the third"
    );

    // each told when its attempt is over
    let told = signals.lock().unwrap().clone();

    for signal in &told {
        patience(PATIENCE, signal.cancelled()).await.unwrap();
    }

    assert_eq!(told.len(), 3, "three attempts");
    client.inner.drop_all();

    // a provider's failure fails the connect, its cause
    let failing = self::client();
    let failed = settled(failing.connect(&WebSocketTransportClientConnectOptions {
        credential: Some((|_signal| async { Err("the token store is away".into()) }).into()),
        ..to(server.port)
    }))
    .await;

    assert_eq!(
        source_of(&failed).as_deref(),
        Some("the token store is away"),
        "its cause"
    );
    assert_eq!(
        (
            is_state(&failing, ReadyState::Closed),
            server.authorizations().len()
        ),
        (true, 2),
        "closed, no upgrade"
    );
}

// spec 13.4, 15.2 and 15.5
#[tokio::test]
async fn refuses_a_credential_that_is_no_field_value_a_space_or_a_tab_first_or_last_among_them_or_over_a_url_in_the_clear_off_the_loopback_before_its_upgrade_goes()
 {
    let server = hearing(None).await;
    let client = client();

    for credential in [
        format!(" {BEARER}"),
        format!("{BEARER} "),
        format!("\t{BEARER}"),
        format!("{BEARER}\t"),
        "Bearer a\r\nb".to_owned(),
        "Bearer \u{e9}".to_owned(),
        "Bearer \u{0}".to_owned(),
    ] {
        let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
            credential: Some(credential.clone().into()),
            ..to(server.port)
        }))
        .await;

        assert!(
            matches!(&refused, Err(TransportError::Refused(error)) if error.to_string() == NO_FIELD_VALUE),
            "{credential:?}: {refused:?}"
        );
    }

    // the upgrade itself would carry it in the clear, a provider's alike, which is never called
    let called = Arc::new(AtomicUsize::new(0));
    let calling = Arc::clone(&called);
    let provider: CredentialProvider = Arc::new(move |_signal| {
        calling.fetch_add(1, Ordering::SeqCst);

        Box::pin(async { Ok(BEARER.to_owned()) })
    });

    for faraway in [
        WebSocketTransportClientConnectOptions {
            credential: Some(BEARER.into()),
            ..WebSocketTransportClientConnectOptions::new("192.0.2.1", server.port)
        },
        WebSocketTransportClientConnectOptions {
            credential: Some(Arc::clone(&provider).into()),
            ..WebSocketTransportClientConnectOptions::new("example.com", server.port)
        },
    ] {
        let refused = settled(client.connect(&faraway)).await;

        assert!(
            matches!(&refused, Err(TransportError::Refused(error)) if error.to_string() == "a credential never crosses off the machine in the clear: connect over wss, or to a host on the loopback"),
            "{refused:?}"
        );
    }

    // nothing moved: no state, no target a reconnection replays, no upgrade sent
    assert_eq!(
        (
            called.load(Ordering::SeqCst),
            client.ready_state(),
            server.heard.lock().unwrap().len()
        ),
        (0, ReadyState::Uninitialized, 0),
        "nothing moved"
    );
    assert!(
        matches!(&client.reconnect(&TransportClientReconnectOptions::default()), Err(TransportError::Refused(error)) if error.to_string() == "the transport client was never connected"),
        "never connected"
    );

    // a provider's value, held alike once handed: the connect fails, and a reconnection does not
    // try again what no attempt would mend
    let handed = Arc::new(Mutex::new(BEARER.to_owned()));
    let (handing, calling) = (Arc::clone(&handed), Arc::clone(&called));
    let renewing = self::client();

    settled(
        renewing.connect(&WebSocketTransportClientConnectOptions {
            credential: Some(
                (move |_signal| {
                    calling.fetch_add(1, Ordering::SeqCst);

                    let credential = handing.lock().unwrap().clone();

                    async move { Ok(credential) }
                })
                .into(),
            ),
            ..to(server.port)
        }),
    )
    .await
    .unwrap();
    *handed.lock().unwrap() = format!("{BEARER} ");

    let refused = reconnected(&renewing, &reconnecting_by((Duration::ZERO, 3))).await;

    assert!(
        matches!(&refused, Err(TransportError::Refused(error)) if error.to_string() == NO_FIELD_VALUE),
        "{refused:?}"
    );
    assert_eq!(
        (
            called.load(Ordering::SeqCst),
            renewing.ready_state(),
            server.authorizations()
        ),
        (2, ReadyState::Closed, vec![vec![BEARER.to_owned()]]),
        "once each"
    );
}

// ── Its message limit ────────────────────────────────────────────────────────────────────────

async fn compares_the_default_received_envelope_bound() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut upgraded = server.next_upgraded().await;
    let maximum = usize::try_from(MAXIMUM_MESSAGE_BYTES).unwrap();

    upgraded.send(Message::Binary(Bytes::from(vec![0_u8; maximum])));

    assert_eq!(
        messages_within(&recorder, 1).await[0].len(),
        16_778_240,
        "whole"
    );

    upgraded.send(Message::Binary(Bytes::from(vec![
        0_u8;
        maximum
            .checked_add(1)
            .unwrap()
    ])));

    let code = upgraded.close_code().await;

    assert_eq!(code, Some(1009), "1009");
    closes_within(&recorder, 1).await;
    assert_eq!(recorder.messages().len(), 1, "the first alone");
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

// ── What its error tells ─────────────────────────────────────────────────────────────────────

// spec 15.1
#[tokio::test]
async fn tells_a_server_that_drops_without_its_closing_handshake_by_a_fin_or_a_reset_by_its_unclean_close_alone_no_error()
 {
    let mut server = raw().await;

    for is_reset in [false, true] {
        let client = client();
        let recorder = recorded(&client);

        settled(client.connect(&to(server.port))).await.unwrap();

        let mut socket = server.next().await;

        if is_reset {
            // a linger of 0: its close an abort, a reset sent rather than a FIN (RFC 9293 §3.10.5)
            socket2::SockRef::from(&socket)
                .set_linger(Some(Duration::ZERO))
                .unwrap();
            drop(socket);
        } else {
            socket.shutdown().await.unwrap();
        }

        closes_within(&recorder, 1).await;

        assert_eq!(
            told_of(&recorder),
            ["close: false false"],
            "its close alone"
        );
    }
}

// spec 15.3 and 15.12: a paused connection reads nothing of its socket, whose end it meets at once
// all the same
#[tokio::test]
async fn tells_its_close_at_once_when_its_server_ends_the_connection_while_it_is_paused_by_a_fin_or_a_reset()
 {
    let mut server = raw().await;

    for is_reset in [false, true] {
        // * no heartbeat, never resumed: its socket's end alone tells its close
        let client = client_of(&WebSocketTransportClientOptions {
            heartbeat: Some(NEVER),
            ..WebSocketTransportClientOptions::default()
        });
        let recorder = recorded(&client);

        settled(client.connect(&to(server.port))).await.unwrap();

        let mut socket = server.next().await;

        client.pause();
        crate::testing::rest(Duration::from_millis(50)).await;

        if is_reset {
            // a linger of 0: its close an abort, a reset sent rather than a FIN (RFC 9293 §3.10.5)
            socket2::SockRef::from(&socket)
                .set_linger(Some(Duration::ZERO))
                .unwrap();
            drop(socket);
        } else {
            socket.shutdown().await.unwrap();
        }

        closes_within(&recorder, 1).await;

        assert_eq!(
            told_of(&recorder),
            ["close: false false"],
            "its close alone"
        );
        assert!(is_state(&client, ReadyState::Closed), "closed");
    }
}

// spec 15.1
#[tokio::test]
async fn tells_a_protocol_error_on_its_connection_once_then_its_unclean_close() {
    let mut server = raw().await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;

    socket.write_all(&reserved_frame()).await.unwrap();
    socket.write_all(&reserved_frame()).await.unwrap();

    // it ends its socket once the client's close came
    assert_eq!(close_code_from(&mut socket).await, Some(1002), "1002");
    socket.shutdown().await.unwrap();
    closes_within(&recorder, 1).await;

    let told = told_of(&recorder);

    assert_eq!(told.len(), 2, "{told:?}");
    assert!(
        told[0].starts_with("error: the connection is closed with 1002"),
        "{told:?}"
    );
    assert_eq!(told[1], "close: false false", "unclean");
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

// spec 15.3: tungstenite raises one `Error::Utf8` for a text message and for a close's reason that
// is no UTF-8, which this side fails with 1007; .NET sends 1002 for the reason, a row of
// docs/support.md
#[tokio::test]
async fn closes_with_1007_a_text_message_from_its_server_that_is_no_utf_8_and_with_1007_a_close_whose_reason_is_no_utf_8()
 {
    let mut server = raw().await;

    for (index, frame) in [
        frame_of(0x1, &[0xff, 0xfe]),
        frame_of(0x8, &[0x03, 0xe8, 0xff, 0xfe]),
    ]
    .into_iter()
    .enumerate()
    {
        let client = client();
        let recorder = recorded(&client);

        settled(client.connect(&to(server.port))).await.unwrap();

        let mut socket = server.next().await;

        socket.write_all(&frame).await.unwrap();

        // it ends its socket once the client's close came
        assert_eq!(
            close_code_from(&mut socket).await,
            Some(1007),
            "case {index}: 1007"
        );
        socket.shutdown().await.unwrap();
        closes_within(&recorder, 1).await;

        let told = told_of(&recorder);

        assert_eq!(told.len(), 2, "case {index}: {told:?}");
        assert!(
            told[0].starts_with("error: the connection is closed with 1007"),
            "case {index}: {told:?}"
        );
        assert_eq!(told[1], "close: false false", "case {index}: unclean");
        assert!(
            is_state(&client, ReadyState::Closed),
            "case {index}: closed"
        );
    }
}

// spec 15.1
#[tokio::test]
async fn fails_with_1009_a_message_past_its_bound_telling_one_error_that_names_maximum_message_bytes_then_an_unclean_close_even_when_its_server_answers_its_close()
 {
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        maximum_message_bytes: Some(1_024),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;

    socket
        .write_all(&frame_of(0x2, &[0_u8; 4_096]))
        .await
        .unwrap();

    // its close answered with a 1009 of its own, then its end
    let sent = close_code_from(&mut socket).await;

    socket.write_all(&close_frame(1009)).await.unwrap();
    socket.shutdown().await.unwrap();
    closes_within(&recorder, 1).await;

    assert_eq!(
        told_of(&recorder),
        [
            "error: the connection is closed with 1009: a message past its maximumMessageBytes, 1024 bytes",
            "close: false false"
        ],
        "one error, then its close"
    );
    assert_eq!(sent, Some(1009), "1009 sent");
}

// spec 15.1
#[tokio::test]
async fn fails_with_1009_a_message_past_its_bound_for_a_server_that_never_answers_telling_one_error_then_an_unclean_close_once_its_close_timeout_passed()
 {
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        close_timeout: Some(Duration::from_millis(200)),
        maximum_message_bytes: Some(1_024),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;
    let began = Instant::now();

    // it reads its close and answers nothing, its socket held open
    socket
        .write_all(&frame_of(0x2, &[0_u8; 4_096]))
        .await
        .unwrap();
    closes_within(&recorder, 1).await;

    assert!(
        began.elapsed() >= Duration::from_millis(150),
        "its close timeout"
    );
    assert_eq!(
        told_of(&recorder),
        [
            "error: the connection is closed with 1009: a message past its maximumMessageBytes, 1024 bytes",
            "close: false false"
        ],
        "one error, then its close"
    );
}

// spec 15.1
// * an error listener that panics is caught as it tells and its panic dropped, as every side drops
// it: the listener after it, its recorder, hears the error alone
#[tokio::test]
async fn fails_its_connection_on_a_protocol_error_whose_error_listener_throws_telling_its_close_all_the_same_and_dropping_what_it_threw()
 {
    struct Throwing;

    impl ClientListener for Throwing {
        fn on_error(&self, _error: &RouterError) {
            panic!("an error listener that throws");
        }
    }

    let mut server = raw().await;
    let client = client();

    client.listen(Arc::new(Throwing));

    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;

    socket.write_all(&reserved_frame()).await.unwrap();
    close_code_from(&mut socket).await;
    socket.shutdown().await.unwrap();

    assert_eq!(
        closes_within(&recorder, 1).await,
        [(false, false)],
        "its close all the same"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");

    let told = told_of(&recorder);

    assert_eq!(told.len(), 2, "one error, then its close: {told:?}");
    assert!(
        told[0].starts_with("error: the connection is closed with 1002"),
        "the error alone, no throw told: {told:?}"
    );
}

// ── Its close timeout ────────────────────────────────────────────────────────────────────────

// spec 15.3
#[tokio::test]
async fn holds_its_close_timeout_to_a_whole_number_of_milliseconds_rounded_refusing_zero_and_runs_on_the_clock_it_is_given()
 {
    let clock = stepping();
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);

    assert!(
        Arc::ptr_eq(&stepping_client(&clock).clock(), &shared),
        "the clock it was given"
    );
    assert_eq!(
        client().clock().description(),
        "the platform's",
        "none given"
    );

    for (given, held) in [
        (Duration::from_micros(1_400), true),
        (Duration::from_millis(1), true),
        (NEVER, true),
        (Duration::ZERO, false),
        (Duration::from_micros(400), false),
        (crate::LONGEST_TIMER + Duration::from_millis(1), false),
    ] {
        let built = WebSocketTransportClient::new(&WebSocketTransportClientOptions {
            close_timeout: Some(given),
            ..WebSocketTransportClientOptions::default()
        });

        assert_eq!(built.is_ok(), held, "{given:?}");

        if let Err(refused) = built {
            assert!(
                refused.to_string().starts_with("a close timeout "),
                "{refused}"
            );
        }
    }
}

// spec 15.3
#[tokio::test]
async fn drops_a_server_that_never_answers_its_disconnect_once_its_close_timeout_passed_telling_no_error_its_close_as_the_disconnect_said()
 {
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        close_timeout: Some(Duration::from_millis(200)),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;
    let began = Instant::now();
    let disconnecting = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();

    // it reads its close and answers nothing, its socket held open
    let sent = close_code_from(&mut socket).await;

    patience(PATIENCE, disconnecting).await.unwrap();

    assert!(
        began.elapsed() >= Duration::from_millis(150),
        "its close timeout"
    );
    assert_eq!(
        (told_of(&recorder), sent),
        (vec!["close: true false".to_owned()], Some(1000)),
        "its close as said"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

#[tokio::test]
async fn waits_for_its_server_to_end_tcp_once_both_closes_went_to_its_close_timeout_or_for_a_second_on_net()
 {
    for by_server in [false, true] {
        let mut server = raw().await;
        let client = client_of(&WebSocketTransportClientOptions {
            close_timeout: Some(Duration::from_secs(3)),
            ..WebSocketTransportClientOptions::default()
        });
        let recorder = recorded(&client);
        settled(client.connect(&to(server.port))).await.unwrap();
        let mut socket = server.next().await;
        let began = Instant::now();
        if by_server {
            socket.write_all(&close_frame(1000)).await.unwrap();
            assert_eq!(close_code_from(&mut socket).await, Some(1000));
            let _closed = closes_within(&recorder, 1).await;
        } else {
            let disconnecting = client
                .disconnect(&TransportClientDisconnectOptions::default())
                .unwrap();
            assert_eq!(close_code_from(&mut socket).await, Some(1000));
            socket.write_all(&close_frame(1000)).await.unwrap();
            patience(PATIENCE, disconnecting).await.unwrap();
        }

        assert!(began.elapsed() >= Duration::from_millis(2_900));
        assert!(began.elapsed() < Duration::from_secs(8));
        assert!(is_state(&client, ReadyState::Closed));
    }
}

#[tokio::test]
async fn drops_a_peer_that_does_not_answer_its_close_at_its_close_timeout_not_at_its_heartbeat() {
    for sends_pong in [false, true] {
        let mut server = raw().await;
        let client = client_of(&WebSocketTransportClientOptions {
            heartbeat: Some(Duration::from_millis(300)),
            close_timeout: Some(Duration::from_secs(3)),
            ..WebSocketTransportClientOptions::default()
        });
        let recorder = recorded(&client);
        settled(client.connect(&to(server.port))).await.unwrap();
        let mut socket = server.next().await;
        assert_eq!(
            patience(PATIENCE, frame_from(&mut socket))
                .await
                .unwrap()
                .unwrap()
                .0,
            0x9
        );
        let began = Instant::now();
        let closing = client
            .disconnect(&TransportClientDisconnectOptions::default())
            .unwrap();
        assert_eq!(close_code_from(&mut socket).await, Some(1000));
        if sends_pong {
            crate::testing::rest(Duration::from_millis(450)).await;
            socket.write_all(b"\x8a\x01\x01").await.unwrap();
        }

        patience(PATIENCE, closing).await.unwrap();
        let elapsed = began.elapsed();
        assert!(elapsed >= Duration::from_millis(2_900));
        assert!(elapsed < Duration::from_secs(8));
        assert_eq!(recorder.closes(), [(true, false)]);
        assert_eq!(
            patience(PATIENCE, frame_from(&mut socket)).await.unwrap(),
            None
        );
    }
}

// spec 15.3
#[tokio::test]
async fn waits_on_its_server_without_end_for_a_close_timeout_of_infinity_closing_once_it_answers() {
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        close_timeout: Some(NEVER),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;
    let disconnecting = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();
    let sent = close_code_from(&mut socket).await;

    // it answers nothing for longer than any close timeout of these tests
    let waited = patience(Duration::from_millis(300), async {
        loop {
            if client.ready_state() != ReadyState::Closing {
                return;
            }

            yield_now().await;
        }
    })
    .await;

    assert_eq!((sent, waited.is_err()), (Some(1000), true), "still closing");

    // its answer, then its end, as a server ends the closing handshake
    socket.write_all(&close_frame(1000)).await.unwrap();
    socket.shutdown().await.unwrap();
    patience(PATIENCE, disconnecting).await.unwrap();

    assert_eq!(told_of(&recorder), ["close: true false"], "clean");
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

// ── Its heartbeat ────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn pings_its_server_once_silent_for_its_heartbeat_over_a_socket_that_can_and_closes_once_its_ping_s_echo_has_not_come_within_its_heartbeat()
 {
    let mut server = raw().await;
    let platform = stepping();
    let client = on_platform(
        &platform,
        &WebSocketTransportClientOptions {
            heartbeat: Some(Duration::from_millis(20)),
            ..WebSocketTransportClientOptions::default()
        },
    );
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;
    let mut pings = 0_usize;

    // three answered, the fourth not
    for beat in 1..=4 {
        platform.advance(Duration::from_millis(20)).await;

        let (opcode, payload) = patience(PATIENCE, frame_from(&mut socket))
            .await
            .unwrap()
            .unwrap();

        assert_eq!(opcode, 0x9, "a ping at beat {beat}");
        pings = pings.saturating_add(1);

        if beat < 4 {
            socket.write_all(&frame_of(0xa, &payload)).await.unwrap();

            // its pong read before the next beat
            answered(&client).await;
        }
    }

    // dropped a heartbeat past the ping it left unanswered, as a network drops it
    platform.advance(Duration::from_millis(20)).await;

    assert_eq!(
        closes_within(&recorder, 1).await,
        [(false, false)],
        "dropped"
    );
    assert_eq!(pings, 4, "four pings");
    assert!(ends(&mut socket).await, "its socket gone");
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

#[tokio::test]
async fn pings_once_silent_for_heartbeat_when_told_nothing() {
    let server = hearing(None).await;
    let platform = stepping();
    let client = on_platform(&platform, &WebSocketTransportClientOptions::default());
    let connecting = client.connect(&to(server.port));

    // its connect within 30 seconds, on the platform's clock when it is given none
    assert_eq!(platform.dues(), [Duration::from_secs(30)], "its connect's");
    settled(connecting).await.unwrap();
    assert_eq!(platform.dues(), [HEARTBEAT], "its heartbeat's");
    // it asks for the root
    assert_eq!(
        server.heard.lock().unwrap()[0].uri().path(),
        "/",
        "the root"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn beats_nothing_over_a_socket_that_cannot_ping_a_browser_s_nor_with_a_heartbeat_of_infinity()
{
    let mut server = raw().await;
    let platform = stepping();
    let client = on_platform(
        &platform,
        &WebSocketTransportClientOptions {
            heartbeat: Some(NEVER),
            ..WebSocketTransportClientOptions::default()
        },
    );

    settled(client.connect(&to(server.port))).await.unwrap();

    let _socket = server.next().await;

    assert!(platform.dues().is_empty(), "nothing armed");
    platform.advance(Duration::from_hours(24)).await;
    assert!(is_state(&client, ReadyState::Open), "open");
    client.inner.drop_all();
}

#[tokio::test]
async fn stops_beating_once_disconnected_dropped_or_closed_by_its_server_and_pings_no_socket_that_is_closing()
 {
    let server = hearing(None).await;
    let platform = stepping();
    let options = WebSocketTransportClientOptions {
        heartbeat: Some(Duration::from_millis(20)),
        close_timeout: Some(NEVER),
        ..WebSocketTransportClientOptions::default()
    };
    let disconnected_one = on_platform(&platform, &options);
    let dropped = on_platform(&platform, &options);
    let closed = on_platform(&platform, &options);
    let recorder = recorded(&closed);
    let mut upgraded = Vec::new();

    for client in [&disconnected_one, &dropped, &closed] {
        settled(client.connect(&to(server.port))).await.unwrap();
        upgraded.push(server.next_upgraded().await);
    }

    assert_eq!(platform.dues().len(), 3, "three beating");

    let disconnecting = disconnected_one
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();

    dropped.inner.drop_all();
    upgraded[2].send(Message::Close(None));
    closes_within(&recorder, 1).await;

    // those that closed beat no more, their timers gone
    assert!(platform.dues().is_empty(), "none beating");
    drop(upgraded);
    patience(PATIENCE, disconnecting).await.unwrap();

    // The server's close ends the heartbeat. The client waits for the server's TCP end.
    let mut raw = raw().await;
    let closing = on_platform(&platform, &options);
    let recorder = recorded(&closing);

    settled(closing.connect(&to(raw.port))).await.unwrap();

    let mut socket = raw.next().await;

    socket.write_all(&close_frame(1001)).await.unwrap();

    assert_eq!(close_code_from(&mut socket).await, Some(1001), "its answer");

    platform.advance(Duration::from_millis(20)).await;
    platform.advance(Duration::from_millis(20)).await;

    assert!(platform.dues().is_empty(), "no heartbeat timer");
    patience(Duration::from_millis(50), frame_from(&mut socket))
        .await
        .unwrap_err();
    socket.shutdown().await.unwrap();
    assert_eq!(closes_within(&recorder, 1).await, [(false, false)]);
}

#[tokio::test]
async fn runs_on_its_platform_s_clock_when_given_none_and_on_a_test_s_once_one_replaces_it() {
    let platform = stepping();
    let replaced: SharedClock = Arc::<SteppingClock>::clone(&platform);
    let on_its_platform = client();
    let on_a_test = on_platform(&platform, &WebSocketTransportClientOptions::default());

    assert_eq!(
        on_its_platform.inner.clock.description(),
        "the platform's",
        "its platform's clock when given none"
    );
    assert!(
        Arc::ptr_eq(&on_a_test.inner.clock, &replaced),
        "the test's once it replaces the platform's"
    );
    // * a replaced platform clock is one of its own, as any clock that is not the platform's
    assert_eq!(
        on_a_test.inner.clock.description(),
        "one of its own",
        "named as one of its own"
    );
}

#[tokio::test]
async fn closes_when_its_server_leaves_its_pings_unanswered_telling_no_error() {
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        heartbeat: Some(Duration::from_millis(40)),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let _socket = server.next().await;

    assert_eq!(
        closes_within(&recorder, 1).await,
        [(false, false)],
        "dropped"
    );
    assert!(recorder.errors().is_empty(), "no error");
}

// ── An upgrade refused ───────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn carries_the_last_failure_of_a_reconnect_an_upgrade_refused_unmarked_named_by_its_status_over_ws()
 {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();
    *server.refusal.lock().unwrap() = Some(BAD_GATEWAY);
    drop(server.next_upgraded().await);
    closes_within(&recorder, 1).await;

    let failed = reconnected(&client, &reconnecting_by((Duration::from_millis(10), 2))).await;
    let Err(TransportError::Reconnect(error)) = &failed else {
        panic!("a reconnect error: {failed:?}");
    };

    assert!(
        matches!(
            error
                .source()
                .and_then(|cause| cause.downcast_ref::<TransportError>()),
            Some(TransportError::Connect(cause)) if cause.message() == "the server refused the upgrade: 502"
        ),
        "{error:?}"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

// ── Paused by its router ─────────────────────────────────────────────────────────────────────

// spec 15.12.17; RFC 6455 §7.1.1
#[tokio::test]
async fn a_paused_connection_closes_cleanly() {
    let server = hearing(None).await;
    let client = client_of(&WebSocketTransportClientOptions {
        close_timeout: Some(Duration::from_secs(2)),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut upgraded = server.next_upgraded().await;

    client.pause();
    upgraded.send(Message::Binary(Bytes::from_static(&[0; 4])));
    crate::testing::rest(Duration::from_millis(50)).await;

    // * paused, its socket reads no more, what it brought held
    assert!(recorder.messages().is_empty(), "held");

    let began = Instant::now();
    let disconnecting = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();

    upgraded.ended().await;
    patience(PATIENCE, disconnecting).await.unwrap();

    // it read its server's Close, its own pause opened: clean, long before its close timeout
    assert_eq!(recorder.closes(), [(true, false)], "clean");
    assert!(
        began.elapsed() < Duration::from_millis(1_500),
        "before its timeout"
    );
    assert!(recorder.messages().is_empty(), "nothing handed");

    // * its pause outlasts the connection: one connected after holds until resumed
    settled(client.connect(&to(server.port))).await.unwrap();

    let again = server.next_upgraded().await;

    again.send(Message::Binary(Bytes::from_static(&[7])));
    crate::testing::rest(Duration::from_millis(50)).await;

    assert!(recorder.messages().is_empty(), "held again");

    client.resume();

    assert_eq!(
        messages_within(&recorder, 1).await,
        [Bytes::from_static(&[7])],
        "handed once resumed"
    );
    client.inner.drop_all();
}

// pauses its client within the hand of each message, as a router at its intake's bound pauses
struct PausingAtOnce {
    client: Mutex<Option<WebSocketTransportClient>>,
}

impl ClientListener for PausingAtOnce {
    fn on_message(&self, _message: TransportMessage) {
        if let Some(client) = self.client.lock().unwrap().as_ref() {
            client.pause();
        }
    }
}

// spec 15.3 and 15.12; RFC 6455 §7.1.7
#[tokio::test]
async fn closes_at_once_a_connection_whose_verdict_falls_behind_a_message_its_router_paused_on_dropping_what_the_pause_holds()
 {
    let mut server = raw().await;

    // * a head RFC 6455 forbids right behind the message paused on, or behind a second one past
    // 125 bytes, in one write: never resumed, it fails at once, the second never handed
    for between in [Vec::new(), frame_of(0x2, &[0x78; 200])] {
        let client = client_of(&WebSocketTransportClientOptions {
            heartbeat: Some(NEVER),
            ..WebSocketTransportClientOptions::default()
        });
        let recorder = recorded(&client);
        let pausing = Arc::new(PausingAtOnce {
            client: Mutex::new(Some(client.clone())),
        });

        client.listen(Arc::<PausingAtOnce>::clone(&pausing));
        settled(client.connect(&to(server.port))).await.unwrap();

        let mut socket = server.next().await;
        let mut written = frame_of(0x2, &[1]);

        written.extend(between);
        written.extend(reserved_frame());
        socket.write_all(&written).await.unwrap();

        assert_eq!(close_code_from(&mut socket).await, Some(1002), "1002");
        socket.shutdown().await.unwrap();
        closes_within(&recorder, 1).await;

        let told = told_of(&recorder);

        assert_eq!(told.len(), 2, "{told:?}");
        assert!(
            told[0].starts_with(
                "error: the connection is closed with 1002: a frame head RFC 6455 forbids, a reserved opcode, 3"
            ),
            "{told:?}"
        );
        assert_eq!(
            recorder.messages(),
            [Bytes::from_static(&[1])],
            "the message paused on alone"
        );
        pausing.client.lock().unwrap().take();
    }
}

// spec 15.3 and 15.12
#[tokio::test]
async fn drops_a_connection_paused_past_twice_its_heartbeat_by_its_own_heartbeat_its_server_answering_every_ping()
 {
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        heartbeat: Some(Duration::from_millis(200)),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);
    let pausing = Arc::new(PausingAtOnce {
        client: Mutex::new(Some(client.clone())),
    });

    // * paused within the hand of a message: it reads nothing more of its server, the echo of its
    // ping among it
    client.listen(Arc::<PausingAtOnce>::clone(&pausing));
    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;

    socket.write_all(&frame_of(0x2, &[1])).await.unwrap();

    let Some((0x9, payload)) = patience(PATIENCE, frame_from(&mut socket)).await.unwrap() else {
        panic!("a ping");
    };

    socket.write_all(&frame_of(0xa, &payload)).await.unwrap();

    assert_eq!(
        patience(PATIENCE, frame_from(&mut socket)).await.unwrap(),
        None,
        "dropped"
    );

    // told closed, unclean, while still paused, and nothing else
    assert_eq!(
        closes_within(&recorder, 1).await,
        [(false, false)],
        "unclean"
    );
    assert!(recorder.errors().is_empty(), "no error");
    pausing.client.lock().unwrap().take();
}

// spec 15.3 and 15.12
#[tokio::test]
async fn drops_a_connection_paused_between_messages_past_twice_its_heartbeat_by_its_own_heartbeat_its_server_answering_every_ping()
 {
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        heartbeat: Some(Duration::from_millis(200)),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;
    let mut frame = patience(PATIENCE, frame_from(&mut socket)).await.unwrap();

    assert!(matches!(frame, Some((0x9, _))), "a ping");

    // * paused once it pinged, outside the hand of a message, as a router pauses on its intake's
    // bound: its read already waits on its server, and reads nothing more of it
    client.pause();

    for _ in 0..20 {
        let Some((0x9, payload)) = &frame else {
            break;
        };

        socket.write_all(&frame_of(0xa, payload)).await.unwrap();
        frame = patience(PATIENCE, frame_from(&mut socket)).await.unwrap();
    }

    assert_eq!(frame, None, "dropped");

    // told closed, unclean, while still paused, and nothing else
    assert_eq!(
        closes_within(&recorder, 1).await,
        [(false, false)],
        "unclean"
    );
    assert!(recorder.errors().is_empty(), "no error");
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

// spec 15.1 and 15.12: its socket's end, which ends a paused connection, drops nothing of one not
// paused; a close its server made is told unclean (spec 15.3)
#[tokio::test]
async fn delivers_each_of_300_messages_its_server_sends_in_one_write_with_its_close_and_its_end_then_tells_its_close()
 {
    let mut server = raw().await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;
    let payloads: Vec<[u8; 2]> = (0_u16..300).map(u16::to_be_bytes).collect();
    let mut bytes: Vec<u8> = payloads
        .iter()
        .flat_map(|payload| frame_of(0x2, payload))
        .collect();

    bytes.extend(close_frame(1000));
    socket.write_all(&bytes).await.unwrap();
    socket.shutdown().await.unwrap();

    assert_eq!(
        closes_within(&recorder, 1).await,
        [(false, false)],
        "its server's"
    );
    assert_eq!(
        recorder.messages(),
        payloads
            .iter()
            .map(|payload| Bytes::copy_from_slice(payload))
            .collect::<Vec<_>>(),
        "each, in order"
    );
    assert!(recorder.errors().is_empty(), "no error");
}

// ── Its runtime ──────────────────────────────────────────────────────────────────────────────

// this side's own, as its server's: a client built outside any runtime runs on the one it is given,
// and none given refuses it as it is built
#[test]
fn runs_on_the_runtime_it_is_given_and_on_the_current_one_alone_when_given_none() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("a runtime");

    assert_eq!(
        WebSocketTransportClient::new(&WebSocketTransportClientOptions::default())
            .expect_err("no runtime")
            .message(),
        "a WebSocket transport client is built within a tokio runtime, or given its handle",
        "none given, outside any runtime"
    );

    let client = WebSocketTransportClient::new(&WebSocketTransportClientOptions {
        runtime: Some(runtime.handle().clone()),
        ..WebSocketTransportClientOptions::default()
    })
    .expect("built outside any runtime, on the one given");
    let server = runtime.block_on(async {
        WebSocketTransportServer::new(&WebSocketTransportServerOptions::default())
            .expect("a server")
    });
    let started = runtime
        .block_on(server.start(&TransportServerStartOptions {
            address: Some("127.0.0.1".to_owned()),
            find_open_port: Some(true),
            ..TransportServerStartOptions::default()
        }))
        .expect("started");

    // its connect and its connection's tasks run on the runtime given
    runtime
        .block_on(client.connect(&WebSocketTransportClientConnectOptions::new(
            "127.0.0.1",
            started.port,
        )))
        .expect("connected");
    assert_eq!(client.ready_state(), ReadyState::Open, "open");
    runtime.block_on(client.dispose()).expect("disposed");
    runtime.block_on(server.stop()).expect("stopped");
}

// ── Not open ─────────────────────────────────────────────────────────────────────────────────

// what a send in a state gives: sent, its ready state's refusal or a disconnection
fn sent_in(sent: Result<Sent, RouterError>) -> String {
    match sent {
        Ok(_) => "sent".to_owned(),
        Err(RouterError::ReadyState(refusal)) => format!("ready state {}", refusal.got().name()),
        Err(RouterError::Disconnected(reason)) => format!("disconnected: {reason}"),
        Err(other) => format!("other: {other}"),
    }
}

// debugging 9.7
#[tokio::test]
async fn refuses_a_close_before_it_connects_and_once_closed() {
    let server = hearing(None).await;
    let client = client();
    let refused = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .err();

    assert!(
        matches!(&refused, Some(TransportError::ReadyState(refusal)) if refusal.got() == ReadyState::Uninitialized),
        "before it connects: {refused:?}"
    );

    settled(client.connect(&to(server.port))).await.unwrap();
    disconnected(&client).await.unwrap();

    let refused = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .err();

    assert!(
        matches!(&refused, Some(TransportError::ReadyState(refusal)) if refusal.got() == ReadyState::Closed),
        "once closed: {refused:?}"
    );
    assert_eq!(
        refused.map(|refusal| refusal.to_string()).as_deref(),
        Some("the transport client is closed, not open"),
        "said why"
    );
}

// debugging 9.7
#[tokio::test]
async fn refuses_a_send_by_its_ready_state_before_the_open_and_as_a_disconnection_after_it_in_each_state_it_holds()
 {
    let mut held = holding().await;
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        close_timeout: Some(Duration::from_millis(100)),
        ..WebSocketTransportClientOptions::default()
    });
    let mut told = Vec::new();

    // never connected
    told.push(("UNINITIALIZED", sent_in(client.send(binary(b"x")))));

    // its handshake unanswered
    let refusing = spawn(client.connect(&to(held.port)));
    let mut socket = held.next().await;

    head_of(&mut socket).await;
    assert!(is_state(&client, ReadyState::Connecting), "connecting");
    told.push(("CONNECTING", sent_in(client.send(binary(b"x")))));

    // a connect its server refused: closed
    socket.write_all(FORBIDDEN.as_bytes()).await.unwrap();
    patience(PATIENCE, refusing)
        .await
        .unwrap()
        .unwrap()
        .expect_err("refused by its server");
    told.push(("CLOSED, failed", sent_in(client.send(binary(b"x")))));

    // a reconnection's attempt, its handshake unanswered, then cancelled
    let cancelling = CancellationToken::new();
    let reconnecting = spawn(
        client
            .reconnect(&TransportClientReconnectOptions {
                signal: Some(cancelling.clone()),
                ..TransportClientReconnectOptions::default()
            })
            .unwrap(),
    );
    let attempt = held.next().await;

    assert!(is_state(&client, ReadyState::Reconnecting), "reconnecting");
    told.push(("RECONNECTING", sent_in(client.send(binary(b"x")))));
    cancelling.cancel();
    patience(PATIENCE, reconnecting)
        .await
        .unwrap()
        .unwrap()
        .expect_err("cancelled");
    drop(attempt);

    // open, then its close unanswered
    settled(client.connect(&to(server.port))).await.unwrap();
    told.push(("OPEN", sent_in(client.send(binary(b"x")))));

    let _open = server.next().await;
    let closing = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();

    assert!(is_state(&client, ReadyState::Closing), "closing");
    told.push(("CLOSING", sent_in(client.send(binary(b"x")))));

    // closed by its own disconnect, past its close timeout
    patience(PATIENCE, closing).await.unwrap();
    told.push(("CLOSED", sent_in(client.send(binary(b"x")))));

    told.extend(dispose_state_cases().await);

    assert_eq!(
        told,
        [
            ("UNINITIALIZED", "ready state UNINITIALIZED".to_owned()),
            ("CONNECTING", "ready state CONNECTING".to_owned()),
            (
                "CLOSED, failed",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
            (
                "RECONNECTING",
                "disconnected: the transport client is reconnecting, not open".to_owned()
            ),
            ("OPEN", "sent".to_owned()),
            (
                "CLOSING",
                "disconnected: the transport client is closing, not open".to_owned()
            ),
            (
                "CLOSED",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
            (
                "fresh",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
            (
                "connecting",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
            (
                "reconnecting",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
            (
                "closing",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
            (
                "quick",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
        ],
        "each state's"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn a_drop_on_a_client_never_connected_does_nothing() {
    compares_disposal_before_connecting(ClientTeardown::Drop).await;
}

#[tokio::test]
async fn a_dispose_on_a_client_never_connected_leaves_it_closed_refusing_a_send_and_a_connect() {
    compares_disposal_before_connecting(ClientTeardown::Dispose).await;
}

#[tokio::test]
async fn a_drop_on_an_open_client_leaves_it_closed_refusing_a_send_and_ready_to_connect_again() {
    compares_disposal_while_open(ClientTeardown::Drop).await;
}

// spec 15.15
#[tokio::test]
async fn a_dispose_on_an_open_client_leaves_it_closed_refusing_a_send_and_a_connect() {
    compares_disposal_while_open(ClientTeardown::Dispose).await;
}

#[tokio::test]
async fn waits_on_its_handshake_without_end_with_an_infinite_timeout_until_its_signal_aborts() {
    compares_an_infinite_handshake().await;
}

#[tokio::test]
async fn waits_on_its_handshake_without_end_with_an_infinite_timeout_until_its_token_is_cancelled()
{
    compares_an_infinite_handshake().await;
}

#[tokio::test]
async fn offers_its_protocols_in_the_handshake() {
    let mut held = holding().await;
    let client = client();
    let signal = CancellationToken::new();
    let connecting = client.connect(&WebSocketTransportClientConnectOptions {
        protocols: Some(vec!["v2.echo".to_owned(), "echo".to_owned()]),
        signal: Some(signal.clone()),
        ..to(held.port)
    });
    let mut socket = held.next().await;
    let request_head = head_of(&mut socket).await;
    assert!(
        String::from_utf8(request_head)
            .unwrap()
            .to_ascii_lowercase()
            .contains("\r\nsec-websocket-protocol: v2.echo, echo\r\n"),
        "the actual offer before any handshake answer"
    );
    signal.cancel();
    assert!(
        is_cancelled(&settled(connecting).await),
        "cancelled while unanswered"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed);
}

#[tokio::test]
async fn rejects_with_a_connect_error_when_nothing_listens() {
    compares_a_refused_connect_and_its_retry().await;
}

#[tokio::test]
async fn throws_what_its_socket_threw_when_nothing_listens_ending_closed_and_can_connect_again() {
    compares_a_refused_connect_and_its_retry().await;
}

#[tokio::test]
async fn rejects_with_a_timeout_error_then_drops_a_socket_that_never_finished_its_handshake() {
    compares_a_timed_out_handshake().await;
}

#[tokio::test]
async fn throws_a_timeout_exception_past_its_timeout_ending_closed_and_drops_the_socket_that_never_finished_its_handshake()
 {
    compares_a_timed_out_handshake().await;
}

#[tokio::test]
async fn dispose_while_connecting_rejects_the_connect_with_a_connect_error() {
    compares_disposal_during_a_handshake(ClientTeardown::Drop).await;
}

#[tokio::test]
async fn dispose_async_while_connecting_fails_the_connect_ending_closed_and_closes_its_socket() {
    compares_disposal_during_a_handshake(ClientTeardown::Dispose).await;
}

#[tokio::test]
async fn only_one_ready_state_is_true_at_a_time() {
    compares_each_held_ready_state().await;
}

#[tokio::test]
async fn holds_one_ready_state_at_a_time_from_uninitialized_to_closed() {
    compares_each_held_ready_state().await;
}

#[tokio::test]
async fn a_connect_cancelled_before_its_handshake_changes_nothing_and_one_cancelled_during_it_ends_closed()
 {
    let server = hearing(None).await;
    let client = client();
    let before = CancellationToken::new();
    before.cancel();
    let refused = settled(client.connect(&WebSocketTransportClientConnectOptions {
        signal: Some(before),
        ..to(server.port)
    }))
    .await;
    assert!(is_cancelled(&refused), "the pre-cancelled connect");
    assert_eq!(
        client.ready_state(),
        ReadyState::Uninitialized,
        "nothing changes"
    );
    assert_eq!(
        server.accepted.load(Ordering::SeqCst),
        0,
        "no socket reaches the server"
    );
    let mut held = holding().await;
    let during = CancellationToken::new();
    let connecting = client.connect(&WebSocketTransportClientConnectOptions {
        signal: Some(during.clone()),
        ..to(held.port)
    });
    let mut socket = held.next().await;
    let request_head = head_of(&mut socket).await;
    assert!(
        request_head.ends_with(b"\r\n\r\n"),
        "its whole upgrade is unanswered"
    );
    during.cancel();
    assert!(
        is_cancelled(&settled(connecting).await),
        "cancelled during the handshake"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert!(ends(&mut socket).await, "its socket closes");
    settled(client.connect(&to(server.port))).await.unwrap();
    assert_eq!(
        client.ready_state(),
        ReadyState::Open,
        "the same client connects again"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn pings_once_silent_for_30_seconds_waits_30_seconds_and_asks_for_the_root_over_ws_when_told_nothing()
 {
    let options = WebSocketTransportClientOptions::default();
    assert!(options.clock.is_none(), "no supplied clock");
    assert!(
        options.maximum_message_bytes.is_none(),
        "no supplied message bound"
    );
    let defaults = client_of(&options);
    assert_eq!(defaults.inner.settings.heartbeat, Duration::from_secs(30));
    assert_eq!(
        defaults.inner.settings.close_timeout,
        Duration::from_secs(5)
    );
    assert_eq!(defaults.inner.settings.maximum_message_bytes, 16_778_240);
    let target = to(80);
    assert_eq!((target.host.as_str(), target.port), (LOOPBACK, 80));
    assert!(
        target.pathname.is_none() && target.secured.is_none() && target.timeout.is_none(),
        "the path, scheme and timeout are not supplied"
    );
    assert!(target.protocols.is_none(), "no supplied protocols");
    let reconnect = TransportClientReconnectOptions::default();
    assert!(
        reconnect.maximum_attempts.is_none() && reconnect.signal.is_none(),
        "no supplied attempt bound or cancellation"
    );
    assert!(
        reconnect.delay.is_none() && reconnect.tap.is_none(),
        "no delay or tap supplied"
    );
    defaults.inner.drop_all();

    // The real default disconnect renders is_clean=true and is_quick=false.
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);
    settled(client.connect(&to(server.port))).await.unwrap();
    let request = server.heard.lock().unwrap()[0].clone();
    assert_eq!(request.uri().path(), "/", "the default pathname");
    assert!(
        request.headers().get(SEC_WEBSOCKET_PROTOCOL).is_none(),
        "no offered protocol"
    );
    patience(
        PATIENCE,
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(
        recorder.closes(),
        [(true, false)],
        "the default close arguments"
    );

    // Its actual connect's default timeout is armed at 30 seconds, over clear TCP.
    let mut held = holding().await;
    let clock = stepping();
    let transport = stepping_client(&clock);
    let connecting = transport.connect(&to(held.port));
    let mut socket = held.next().await;
    let request_head = head_of(&mut socket).await;
    assert!(
        request_head.starts_with(b"GET / HTTP/1.1\r\n"),
        "the root over ws, with no TLS"
    );
    assert_eq!(
        clock.dues(),
        [Duration::from_secs(30)],
        "the real default timeout"
    );
    clock.advance(Duration::from_secs(29)).await;
    assert_eq!(
        transport.ready_state(),
        ReadyState::Connecting,
        "not timed out at 29 seconds"
    );
    clock.advance(Duration::from_secs(1)).await;
    let refused = settled(connecting).await;
    assert!(
        is_timed_out(&refused, Duration::from_secs(30)),
        "timed out at exactly 30 seconds"
    );
    assert_eq!(transport.ready_state(), ReadyState::Closed);
    assert!(ends(&mut socket).await, "the unanswered socket closes");
}

#[tokio::test]
async fn reconnects_an_open_transport_without_emitting_close() {
    compares_replacing_an_open_connection().await;
}

#[tokio::test]
async fn reconnects_an_open_client_without_raising_a_close_its_replaced_connection_closed_at_the_server()
 {
    compares_replacing_an_open_connection().await;
}

#[tokio::test]
async fn emits_what_the_server_sends_text_as_text_binary_as_bytes() {
    compares_incoming_text_and_binary().await;
}

#[tokio::test]
async fn emits_what_the_server_sends_text_as_a_string_binary_as_an_array_buffer() {
    compares_incoming_text_and_binary().await;
}

struct TransportPeerEvents {
    connections: mpsc::UnboundedSender<crate::router::types::ConnectionHandle>,
    closes: mpsc::UnboundedSender<(bool, crate::router::types::ConnectionHandle)>,
}

impl crate::transport::ServerListener for TransportPeerEvents {
    fn on_connection(&self, connection_handle: &crate::router::types::ConnectionHandle) {
        self.connections.send(Arc::clone(connection_handle)).ok();
    }

    fn on_close(
        &self,
        was_clean: bool,
        connection_handle: &crate::router::types::ConnectionHandle,
    ) {
        self.closes
            .send((was_clean, Arc::clone(connection_handle)))
            .ok();
    }
}

struct TransportPeers {
    server: WebSocketTransportServer,
    port: u16,
    connections: mpsc::UnboundedReceiver<crate::router::types::ConnectionHandle>,
    closes: mpsc::UnboundedReceiver<(bool, crate::router::types::ConnectionHandle)>,
}

async fn transport_peers() -> TransportPeers {
    let (connections, accepted) = mpsc::unbounded_channel();
    let (closes, ended) = mpsc::unbounded_channel();
    let server = WebSocketTransportServer::new(&WebSocketTransportServerOptions {
        close_timeout: Some(Duration::from_millis(100)),
        ..WebSocketTransportServerOptions::default()
    })
    .unwrap();
    server.listen(Arc::new(TransportPeerEvents {
        connections,
        closes,
    }));
    let bound = patience(
        PATIENCE,
        server.start(&TransportServerStartOptions {
            address: Some(LOOPBACK.to_owned()),
            find_open_port: Some(true),
            ..TransportServerStartOptions::default()
        }),
    )
    .await
    .unwrap()
    .unwrap();
    TransportPeers {
        server,
        port: bound.port,
        connections: accepted,
        closes: ended,
    }
}

struct UponClientClose<F>(F);

impl<F: Fn() + Send + Sync> ClientListener for UponClientClose<F> {
    fn on_close(&self, _was_clean: bool, _is_quick: bool) {
        (self.0)();
    }
}

#[tokio::test]
async fn throws_a_reconnect_exception_from_what_its_socket_threw_when_the_server_is_gone() {
    let mut observed = transport_peers().await;
    let client = client();
    let (offered, mut pending) = mpsc::unbounded_channel();
    let within = client.clone();
    let listener: Arc<dyn ClientListener> = Arc::new(UponClientClose(move || {
        offered
            .send(within.reconnect(&TransportClientReconnectOptions {
                maximum_attempts: Some(1),
                ..TransportClientReconnectOptions::default()
            }))
            .ok();
    }));
    client.listen(Arc::clone(&listener));
    settled(client.connect(&to(observed.port))).await.unwrap();
    drop(
        patience(PATIENCE, observed.connections.recv())
            .await
            .unwrap()
            .unwrap(),
    );
    patience(PATIENCE, observed.server.stop())
        .await
        .unwrap()
        .unwrap();
    let triggered = patience(PATIENCE, pending.recv()).await;
    // The listener holds a client clone: take it off before unwrapping any failure.
    client.unlisten(&listener);
    let reconnecting = triggered
        .expect("the close listener runs")
        .expect("a reconnect is offered")
        .expect("accepted from the close listener");
    let failed = patience(PATIENCE, reconnecting).await.unwrap();
    let Err(TransportError::Reconnect(error)) = &failed else {
        panic!("a reconnect error: {failed:?}");
    };
    assert!(
        matches!(
            error
                .source()
                .and_then(|cause| cause.downcast_ref::<TransportError>()),
            Some(TransportError::Connect(_))
        ),
        "the actual socket connect failure is retained"
    );
    assert_eq!(
        client.ready_state(),
        ReadyState::Closed,
        "closed after its one attempt"
    );
    client.inner.drop_all();
}

#[tokio::test]
async fn emits_close_with_was_clean_true_and_was_quick_true_when_the_client_quickly_disconnects() {
    compares_a_quick_close().await;
}

#[tokio::test]
async fn says_a_quick_close_was_quick_and_settles_it_without_waiting_on_the_server() {
    compares_a_quick_close().await;
}

#[tokio::test]
async fn emits_close_with_was_clean_false_and_was_quick_false_when_the_server_disconnects_and_refuses_a_send_after_it()
 {
    compares_a_server_close().await;
}

#[tokio::test]
async fn says_a_close_the_server_made_was_neither_clean_nor_quick_and_refuses_a_send_after_it() {
    compares_a_server_close().await;
}

#[tokio::test]
async fn a_drop_during_a_close_settles_it_without_a_close_a_second_close_refused_meanwhile_and_it_can_connect_again()
 {
    compares_disposal_during_a_close(ClientTeardown::Drop).await;
}

// spec 15.15
#[tokio::test]
async fn a_dispose_during_a_close_settles_it_its_close_told_once_a_second_close_refused_meanwhile_and_a_connect_after_it_refused()
 {
    compares_disposal_during_a_close(ClientTeardown::Dispose).await;
}

// `Dispose` is the public dispose, final: a clean close, then the drop, as `DisposeAsync` and
// `[Symbol.asyncDispose]` are; `Drop` is the drop alone, which a reconnection uses, not final
#[derive(Clone, Copy)]
enum ClientTeardown {
    Drop,
    Disconnect,
    DefaultedDisconnect,
    Dispose,
}

// the close timeout of a client whose close waits on a server that never answers it
const CLOSE_WAIT: Duration = Duration::from_millis(200);

impl ClientTeardown {
    // a connect once it ended: open again after a drop; refused after a dispose, its state kept
    async fn connects_again(self, client: &WebSocketTransportClient, port: u16) {
        let connected = settled(client.connect(&to(port))).await;

        if matches!(self, Self::Dispose) {
            assert!(
                matches!(&connected, Err(TransportError::Refused(refusal)) if refusal.message() == "the transport client is disposed"),
                "refused once disposed: {connected:?}"
            );
            assert!(is_state(client, ReadyState::Closed), "still closed");
        } else {
            connected.unwrap();
            assert!(is_state(client, ReadyState::Open), "open again");
            client.inner.drop_all();
        }
    }

    async fn finish(self, client: &WebSocketTransportClient) {
        let closing = match self {
            Self::Drop => {
                client.inner.drop_all();
                return;
            }
            Self::Disconnect => client
                .disconnect(&TransportClientDisconnectOptions::default())
                .unwrap(),
            Self::DefaultedDisconnect => client
                .disconnect(&TransportClientDisconnectOptions {
                    is_clean: Some(true),
                    is_quick: Some(false),
                })
                .unwrap(),
            Self::Dispose => {
                patience(PATIENCE, client.dispose()).await.unwrap().unwrap();
                return;
            }
        };
        patience(PATIENCE, closing).await.unwrap();
    }
}

#[tokio::test]
async fn its_own_close_or_dispose_raises_a_clean_close_not_quick_on_both_ends() {
    for ending in [
        ClientTeardown::Disconnect,
        ClientTeardown::DefaultedDisconnect,
        ClientTeardown::Dispose,
    ] {
        let mut observed = transport_peers().await;
        let client = client();
        let recorder = recorded(&client);
        settled(client.connect(&to(observed.port))).await.unwrap();
        let handle = patience(PATIENCE, observed.connections.recv())
            .await
            .unwrap()
            .unwrap();
        ending.finish(&client).await;
        assert_eq!(
            closes_within(&recorder, 1).await,
            [(true, false)],
            "the client's clean non-quick close"
        );
        assert_eq!(client.ready_state(), ReadyState::Closed);
        assert_eq!(
            patience(PATIENCE, observed.closes.recv())
                .await
                .unwrap()
                .unwrap(),
            (true, handle),
            "the same handle closes cleanly at the server"
        );
        patience(PATIENCE, observed.server.stop())
            .await
            .unwrap()
            .unwrap();
    }
}

#[tokio::test]
async fn closes_with_1009_a_message_past_an_envelope_s_limit_16_778_240_bytes_over_ws_when_told_no_bound()
 {
    compares_the_default_received_envelope_bound().await;
}

#[tokio::test]
async fn closes_with_1009_a_message_past_an_envelope_s_limit_16778240_bytes_when_told_no_bound() {
    compares_the_default_received_envelope_bound().await;
}

#[tokio::test]
async fn raises_no_message_for_what_comes_after_it_sent_its_close() {
    let mut held = raw().await;
    let client = client();
    let recorder = recorded(&client);
    settled(client.connect(&to(held.port))).await.unwrap();
    let mut socket = held.next().await;
    socket.write_all(&frame_of(0x2, &[1])).await.unwrap();
    assert_eq!(
        messages_within(&recorder, 1).await,
        [Bytes::from_static(&[1])]
    );

    let closing = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();
    assert_eq!(
        close_code_from(&mut socket).await,
        Some(1000),
        "the client's close reaches its peer first"
    );
    // A real peer can still write data before its close answer. That data must be drained silently.
    socket.write_all(&frame_of(0x2, &[2])).await.unwrap();
    socket.write_all(&close_frame(1000)).await.unwrap();
    patience(PATIENCE, closing).await.unwrap();
    assert_eq!(closes_within(&recorder, 1).await, [(true, false)]);
    assert_eq!(
        recorder.messages(),
        [Bytes::from_static(&[1])],
        "only the message before close"
    );
    assert_eq!(recorder.errors(), Vec::<String>::new(), "no error");
    assert_eq!(client.ready_state(), ReadyState::Closed);
}

// ── Its frame meter (decision 0056) ──────────────────────────────────────────────────────────

// a head of a server's frame, unmasked: `fin`, `opcode`, and the length it announces
fn head_announcing(opcode: u8, (fin, length): (bool, u64)) -> Vec<u8> {
    let mut head = vec![if fin { 0x80 } else { 0 } | opcode];

    if length < 126 {
        head.push(u8::try_from(length).unwrap());
    } else if let Ok(medium) = u16::try_from(length) {
        head.push(126);
        head.extend_from_slice(&medium.to_be_bytes());
    } else {
        head.push(127);
        head.extend_from_slice(&length.to_be_bytes());
    }

    head
}

// a frame of a server's, not final: its opcode and its payload, under 126 bytes
fn fragment_of(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = head_announcing(opcode, (false, u64::try_from(payload.len()).unwrap()));

    frame.extend_from_slice(payload);
    frame
}

// spec 15.3
#[tokio::test]
async fn fails_with_1009_at_its_head_without_waiting_for_its_payload_a_frame_that_would_take_its_message_past_maximum_message_bytes_a_continuation_among_them()
 {
    // its head alone, written with its 101 in one write, its payload never sent
    let mut server = raw_writing(head_announcing(0x2, (true, 100_000))).await;
    let client = client_of(&WebSocketTransportClientOptions {
        maximum_message_bytes: Some(1_024),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;

    assert_eq!(
        close_code_from(&mut socket).await,
        Some(1009),
        "1009 at its head"
    );
    socket.shutdown().await.unwrap();
    closes_within(&recorder, 1).await;
    assert_eq!(
        told_of(&recorder),
        [
            "error: the connection is closed with 1009: a message past its maximumMessageBytes, 1024 bytes",
            "close: false false"
        ],
        "one error, then its close"
    );

    // a continuation whose head takes its message past
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        maximum_message_bytes: Some(1_024),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;
    let mut written = fragment_of(0x2, &[0; 100]);

    written.extend(head_announcing(0x0, (true, 1_000)));
    socket.write_all(&written).await.unwrap();

    assert_eq!(
        close_code_from(&mut socket).await,
        Some(1009),
        "1009 at its head"
    );
    socket.shutdown().await.unwrap();
    closes_within(&recorder, 1).await;
    assert_eq!(recorder.messages(), Vec::<Bytes>::new(), "nothing handed");
}

// spec 15.3
#[tokio::test]
async fn fails_with_1008_the_frame_past_maximum_message_frames_at_its_head_an_empty_frame_counting()
{
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        maximum_message_frames: Some(3),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;
    let mut whole = fragment_of(0x2, &[1]);

    // three frames, a ping between them counting for none, are one message
    whole.extend(fragment_of(0x0, &[]));
    whole.extend(frame_of(0x9, b"beat"));
    whole.extend(frame_of(0x0, &[2]));
    socket.write_all(&whole).await.unwrap();

    assert_eq!(
        messages_within(&recorder, 1).await,
        [Bytes::from_static(&[1, 2])],
        "one message of three frames"
    );

    let mut past = fragment_of(0x2, &[1]);

    past.extend(fragment_of(0x0, &[]));
    past.extend(fragment_of(0x0, &[]));
    past.extend(head_announcing(0x0, (true, 10)));
    socket.write_all(&past).await.unwrap();

    assert_eq!(
        close_code_from(&mut socket).await,
        Some(1008),
        "1008 at the fourth frame's head"
    );
    socket.shutdown().await.unwrap();
    closes_within(&recorder, 1).await;
    assert_eq!(
        told_of(&recorder),
        [
            "error: the connection is closed with 1008: a message past its maximumMessageFrames, 3 frames",
            "close: false false"
        ],
        "one error, then its close"
    );
}

// spec 15.3
#[tokio::test]
async fn fails_with_1002_a_frame_head_rfc_6455_forbids_before_its_platform_reads_it() {
    let heads: [(&[u8], &str); 4] = [
        (&[0xC2, 0x00], "a reserved bit set"),
        (&[0x80, 0x00], "a continuation with no message under way"),
        (&[0x82, 0x81, 1, 2, 3, 4, 5], "a masked frame"),
        (
            &[0x82, 0x7F, 0x80, 0, 0, 0, 0, 0, 0, 0],
            "a 64-bit length with its top bit set",
        ),
    ];

    for (head, why) in heads {
        let mut server = raw().await;
        let client = client();
        let recorder = recorded(&client);

        settled(client.connect(&to(server.port))).await.unwrap();

        let mut socket = server.next().await;

        socket.write_all(head).await.unwrap();

        assert_eq!(
            close_code_from(&mut socket).await,
            Some(1002),
            "{why}: 1002"
        );
        socket.shutdown().await.unwrap();
        closes_within(&recorder, 1).await;
        assert_eq!(
            told_of(&recorder),
            [
                format!(
                    "error: the connection is closed with 1002: a frame head RFC 6455 forbids, {why}"
                ),
                "close: false false".to_owned()
            ],
            "{why}: one error, then its close"
        );
    }
}

// spec 15.3
#[tokio::test]
async fn reads_a_message_of_frames_past_64_kib_whose_first_came_with_its_101() {
    let payload = vec![0x2a_u8; 200_000];
    let mut written = head_announcing(0x2, (true, 200_000));

    written.extend_from_slice(&payload[..1_000]);

    let mut server = raw_writing(written).await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut socket = server.next().await;

    socket.write_all(&payload[1_000..]).await.unwrap();

    assert_eq!(
        messages_within(&recorder, 1).await,
        [Bytes::from(payload)],
        "one message, as it was sent"
    );
    assert_eq!(recorder.errors(), Vec::<String>::new(), "no error");
}

// ── Its dispose, final (spec 15.15, decision 0059) ────────────────────────────────────────────

// what a connect or a reconnect after a dispose is refused with
fn is_refused_as_disposed(outcome: &Result<(), TransportError>) -> bool {
    matches!(outcome, Err(TransportError::Refused(refusal)) if refusal.message() == "the transport client is disposed")
}

#[tokio::test]
async fn a_dispose_disconnects_an_open_client_and_leaves_one_never_opened_closed() {
    let mut observed = transport_peers().await;
    let client = client();
    let recorder = recorded(&client);

    settled(client.connect(&to(observed.port))).await.unwrap();

    let handle = patience(PATIENCE, observed.connections.recv())
        .await
        .unwrap()
        .unwrap();

    patience(PATIENCE, client.dispose())
        .await
        .unwrap()
        .expect("disposed");

    assert_eq!(recorder.closes(), [(true, false)], "its clean close");
    assert_eq!(
        patience(PATIENCE, observed.closes.recv())
            .await
            .unwrap()
            .unwrap(),
        (true, handle),
        "closed cleanly at its server"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");

    let fresh = self::client();
    let at_fresh = recorded(&fresh);

    patience(PATIENCE, fresh.dispose())
        .await
        .unwrap()
        .expect("disposed");

    assert!(at_fresh.closes().is_empty(), "nothing told");
    assert!(is_state(&fresh, ReadyState::Closed), "closed");
    patience(PATIENCE, observed.server.stop())
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn refuses_a_connect_or_a_reconnect_once_disposed_its_state_kept_no_reconnect_told() {
    let server = hearing(None).await;
    let client = client();
    let recorder = recorded(&client);
    let timed = WebSocketTransportClientConnectOptions {
        timeout: Some(Duration::from_millis(100)),
        ..to(server.port)
    };

    settled(client.connect(&timed)).await.unwrap();
    patience(PATIENCE, client.dispose())
        .await
        .unwrap()
        .expect("disposed");

    let accepted = server.accepted.load(Ordering::SeqCst);

    // * refused ahead of what else it would refuse: a timeout out of bounds, a credential off the
    // machine in the clear, a client closed
    assert!(
        is_refused_as_disposed(
            &settled(client.connect(&WebSocketTransportClientConnectOptions {
                timeout: Some(Duration::ZERO),
                ..timed.clone()
            }))
            .await
        ),
        "a timeout out of bounds"
    );
    assert!(
        is_refused_as_disposed(
            &settled(client.connect(&WebSocketTransportClientConnectOptions {
                credential: Some("Bearer t".into()),
                ..WebSocketTransportClientConnectOptions::new("bead.example", server.port)
            }))
            .await
        ),
        "a credential in the clear"
    );
    assert!(
        is_refused_as_disposed(&settled(client.connect(&timed)).await),
        "a connect"
    );
    assert!(
        is_refused_as_disposed(
            &client
                .reconnect(&reconnecting_by((Duration::ZERO, 1)))
                .map(drop)
        ),
        "a reconnect"
    );

    // past a reconnection's first attempt, made at once, its connect's timeout, and 1 s
    crate::testing::rest(Duration::from_millis(100 + 1_000 + 1)).await;

    assert_eq!(
        recorder.told.lock().unwrap().reconnects,
        0,
        "no reconnect told"
    );
    assert_eq!(
        server.accepted.load(Ordering::SeqCst),
        accepted,
        "no connection"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed still");

    // never connected: refused as disposed, not as never connected, closed still
    let never = self::client();

    patience(PATIENCE, never.dispose())
        .await
        .unwrap()
        .expect("disposed");
    assert!(
        is_refused_as_disposed(
            &never
                .reconnect(&reconnecting_by((Duration::ZERO, 1)))
                .map(drop)
        ),
        "a reconnect, never connected"
    );
    assert!(
        is_refused_as_disposed(&settled(never.connect(&timed)).await),
        "a connect, never connected"
    );
    assert!(is_state(&never, ReadyState::Closed), "closed");
}

// ! its server refuses each upgrade until the dispose, then takes them: a port held and never
// listening would serve as well, but a connect given up by its timeout may still reach a listener
// bound there later on some platforms, which is not what this test is about
#[tokio::test]
async fn a_dispose_cancels_a_reconnection_under_way_which_reopens_no_connection() {
    let server = hearing(Some(FORBIDDEN)).await;
    let client = client();
    let (waited, mut waits) = mpsc::unbounded_channel();
    let timed = WebSocketTransportClientConnectOptions {
        timeout: Some(Duration::from_millis(100)),
        ..to(server.port)
    };

    // its first attempt refused
    assert!(
        matches!(
            settled(client.connect(&timed)).await,
            Err(TransportError::Connect(_))
        ),
        "refused"
    );

    let reconnection = client
        .reconnect(&TransportClientReconnectOptions {
            tap: Some(Arc::new(move |delay, attempt| {
                waited.send((delay, attempt)).ok();
            })),
            ..reconnecting_by((Duration::from_millis(50), 3))
        })
        .unwrap();

    assert_eq!(
        patience(PATIENCE, waits.recv()).await.unwrap(),
        Some((Duration::from_millis(50), 1)),
        "waiting after its first attempt"
    );

    // * the dispose between two attempts; its server takes connections again after it
    patience(PATIENCE, client.dispose())
        .await
        .unwrap()
        .expect("disposed");

    let accepted = server.accepted.load(Ordering::SeqCst);

    *server.refusal.lock().unwrap() = None;
    // past the attempts left, each its delay and its connect's timeout, and 1 s
    crate::testing::rest(Duration::from_millis(1_500)).await;

    let refused = patience(PATIENCE, reconnection).await.unwrap();

    assert!(
        matches!(&refused, Err(TransportError::Cancelled { .. })),
        "cancelled: {refused:?}"
    );
    assert_eq!(
        server.accepted.load(Ordering::SeqCst),
        accepted,
        "no connection"
    );
    assert!(is_state(&client, ReadyState::Closed), "closed");
}

#[tokio::test]
async fn a_later_dispose_settles_with_the_first_telling_no_second_close() {
    let mut server = raw().await;
    let client = client_of(&WebSocketTransportClientOptions {
        close_timeout: Some(CLOSE_WAIT),
        ..WebSocketTransportClientOptions::default()
    });
    let recorder = recorded(&client);

    settled(client.connect(&to(server.port))).await.unwrap();

    // its server never answers the close
    let _socket = server.next().await;

    // * the second made while the first's clean close waits on its server
    let first = client.dispose();

    yield_now().await;

    let second = client.dispose();

    assert!(is_state(&client, ReadyState::Closing), "its close waits");
    patience(PATIENCE, first)
        .await
        .unwrap()
        .expect("the first disposed");
    patience(PATIENCE, second)
        .await
        .unwrap()
        .expect("the second disposed, alike");
    // * past its close timeout, and a second beside
    crate::testing::rest(CLOSE_WAIT.saturating_add(Duration::from_secs(1))).await;

    assert_eq!(recorder.closes().len(), 1, "one close told");

    // a third, after both, settles with them
    patience(PATIENCE, client.dispose())
        .await
        .unwrap()
        .expect("disposed");
    assert_eq!(recorder.closes().len(), 1, "no other close");
}

async fn dispose_state_cases() -> Vec<(&'static str, String)> {
    let mut refusals = Vec::new();
    let mut states = Vec::new();
    for phase in ["fresh", "connecting", "reconnecting"] {
        let mut held = holding().await;
        let client = client();
        let heard = recorded(&client);
        let mut peers = Vec::new();
        if phase == "reconnecting" {
            let opened = client.connect(&to(held.port));
            peers.push(
                tokio_tungstenite::accept_async(held.next().await)
                    .await
                    .unwrap(),
            );
            settled(opened).await.expect("opened");
        }
        let interrupted: Option<BoxFuture<Result<(), TransportError>>> = match phase {
            "connecting" => Some(Box::pin(client.connect(&to(held.port)))),
            "reconnecting" => Some(
                client
                    .reconnect(&TransportClientReconnectOptions::default())
                    .expect("reconnecting"),
            ),
            _ => None,
        };
        let waiting = if interrupted.is_some() {
            Some(held.next().await)
        } else {
            None
        };
        patience(PATIENCE, client.dispose())
            .await
            .unwrap()
            .expect("disposed");
        states.push((phase, client.ready_state()));
        refusals.push((phase, sent_in(client.send(binary(b"x")))));
        if let Some(interrupted) = interrupted {
            let reason = patience(PATIENCE, interrupted)
                .await
                .expect("within patience")
                .expect_err("interrupted")
                .to_string();
            assert!(
                reason.contains(if phase == "connecting" {
                    "disposed"
                } else {
                    "cancelled"
                }),
                "{phase}: {reason}"
            );
        }
        yield_now().await;
        states.push((phase, client.ready_state()));
        assert!(heard.closes().is_empty(), "no close after dispose");
        drop(waiting);
        drop(peers);
    }
    assert!(
        states.iter().all(|(_, state)| *state == ReadyState::Closed),
        "{states:?}"
    );
    refusals.extend(dispose_disconnect_cases().await);
    refusals
}

async fn dispose_disconnect_cases() -> Vec<(&'static str, String)> {
    let mut refusals = Vec::new();
    for quick in [false, true] {
        let mut server = raw().await;
        let client = client_of(&WebSocketTransportClientOptions {
            close_timeout: Some(CLOSE_WAIT),
            ..WebSocketTransportClientOptions::default()
        });
        let heard = recorded(&client);
        settled(client.connect(&to(server.port)))
            .await
            .expect("opened");
        let mut peer = server.next().await;
        if quick {
            // a send is no exchange here: nothing waits on its answer
            assert_eq!(sent_in(client.send(binary(b"x"))), "sent");
        }
        let disconnecting = client
            .disconnect(&TransportClientDisconnectOptions {
                is_quick: Some(quick),
                ..TransportClientDisconnectOptions::default()
            })
            .unwrap();
        patience(PATIENCE, client.dispose())
            .await
            .unwrap()
            .expect("disposed");
        let state_at_settle = client.ready_state();
        let closes_at_settle = heard.closes();
        let errors_at_settle = heard.errors();
        patience(PATIENCE, disconnecting).await.unwrap();
        refusals.push((
            if quick { "quick" } else { "closing" },
            sent_in(client.send(binary(b"x"))),
        ));
        peer.write_all(&[0x88, 0x02, 0x03, 0xe8]).await.ok();
        crate::testing::rest(CLOSE_WAIT.saturating_add(Duration::from_secs(1))).await;
        assert_eq!(state_at_settle, ReadyState::Closed);
        assert_eq!(closes_at_settle, [(true, quick)]);
        assert_eq!(errors_at_settle, Vec::<String>::new());
        assert_eq!(client.ready_state(), ReadyState::Closed);
        assert_eq!(heard.closes(), closes_at_settle);
        assert_eq!(heard.errors(), Vec::<String>::new());
    }
    refusals
}

#[tokio::test]
async fn refuses_a_message_bound_outside_64_to_1073741823_as_its_transport_is_built() {
    for value in [63, 0, 1_073_741_824] {
        let options = WebSocketTransportClientOptions {
            maximum_message_bytes: Some(value),
            ..WebSocketTransportClientOptions::default()
        };
        assert_eq!(
            WebSocketTransportClient::new(&options)
                .expect_err("message range")
                .to_string(),
            format!("maximumMessageBytes is a whole number from 64 to 1073741823, not {value}")
        );
    }
}
