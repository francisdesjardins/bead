//! The MQTT 5 adapter against a scripted MQTT 5 peer, `testing::mqtt_script`, which writes each
//! answer itself and reads every packet as it goes; and, in `fixture`, a link through the Mosquitto
//! `BEAD_MQTT_URL` names. The TypeScript side's `createMqttBrokerAdapter` tests and the C# side's
//! `MqttBrokerAdapterTests` play the same sentences.

use crate::transport::ClientTransport as _;
use core::cell::Cell;
use core::time::Duration;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::TlsOptions;
use crate::broker::adapter::{
    BrokerAdapter, BrokerCapabilities, BrokerDelivery, BrokerDown, BrokerError, BrokerListener,
    BrokerMessage, BrokerPublication, BrokerPublished, BrokerStart, BrokerSubscription,
};
use crate::broker::parcel::{Parcel, ParcelRead, kinds, read_parcel, write_parcel};
use crate::broker::participant::{BrokerParticipant, BrokerParticipantOptions};
use crate::broker::transport_client::{
    BrokerTransportClientConnectOptions, BrokerTransportClientOptions,
};
use crate::broker::transport_server::BrokerTransportServerOptions;
use crate::mqtt::adapter::{MqttBrokerAdapter, MqttBrokerAdapterOptions, TRANSPORT_MQTT};
use crate::mqtt::packets::{
    LARGEST_PACKET_SIZE, MAXIMUM_PACKET_SIZE, MqttPublishShapeOptions, largest_payload,
};
use crate::net::credential::{CredentialProvider, CredentialProviderError};
use crate::net::racing::recording;
use crate::net::resettable::{Resettable, Resetter};
use crate::router::types::{BoxFuture, RouterError, TransportMessage};
use crate::runtime::clock::{Clock, Schedule};
use crate::runtime::duration::NEVER;
use crate::testing::mqtt_script::{
    Connack, Kind, MqttScript, MqttScriptOptions, Publish, Scripted, ScriptedLink, connack,
    disconnect, pingresp, puback, publish, suback, unsuback, unsubscribe_bytes,
};
use crate::testing::parcels::{self, ParcelFields, ParcelReading};
use crate::testing::{Instant, SteppingClock, rest, spawn, tls};
use crate::transport::{ClientListener, ReadyState, RouterClientTransport};

mod ends;
mod fixture;
mod reading;
pub(super) mod websocket;

const ID: &str = "ada";
const PASSWORD: &str = "secret";
const PATIENCE: Duration = Duration::from_secs(5);

#[tokio::test]
async fn finishes_a_publication_at_most_once_asked_in_the_turn_of_its_stop() {
    let script = script().await;
    let mut options = options_of(&script);
    options.delivery = Some(BrokerDelivery::AtMostOnce);
    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    let pending: Vec<_> = (1..=4_u8)
        .map(|index| adapter.publish(publication(inbox(), &[index])))
        .collect();
    let stopping = adapter.stop();
    stopping.await;

    for publishing in pending {
        assert_eq!(publishing.await.unwrap(), BrokerPublished::Taken);
    }
    assert_eq!(
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0 }
    );
    assert_eq!(payloads_of(&sent_of(&link)), vec![1, 2, 3, 4]);
    assert_eq!(
        link.kinds(),
        vec![
            Kind::Connect,
            Kind::Publish,
            Kind::Publish,
            Kind::Publish,
            Kind::Publish,
            Kind::Disconnect
        ]
    );
    assert!(
        sent_of(&link)
            .iter()
            .all(|packet| packet.publish().unwrap().qos == 0)
    );
    assert!(!adapter.is_linked());
    assert_eq!(heard.downs(), vec![]);
}

// spec 15.21, 15.28
#[tokio::test]
async fn names_the_brokers_open_refusal_when_a_puback_of_0x87_comes_before_its_disconnect() {
    let script = script().await;

    for _ in 0..12 {
        let participant = BrokerParticipant::new(
            Arc::new(adapter_of(&options_of(&script))),
            &BrokerParticipantOptions {
                reconnects: Some(false),
                ..BrokerParticipantOptions::default()
            },
        )
        .unwrap();
        let starting = spawn(participant.start());
        let link = script.link(PATIENCE).await.unwrap();
        link.send(connack(&Connack::default()));
        suback_of(&link, 1).await;
        starting.await.unwrap().unwrap();

        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .unwrap();
        let opening = spawn(client.connect(&BrokerTransportClientConnectOptions::new("peer")));
        let open = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
        assert_eq!(open.publish().unwrap().topic, "bead/s/peer");

        let mut bytes = puback_bytes(0x40, (open.identifier(), 0x87));
        bytes.extend(disconnect(0x87));
        link.send(bytes);
        link.end();

        let error = crate::testing::patience(PATIENCE, opening)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err()
            .to_string();
        assert!(error.contains("its broker refused an OPEN"), "{error}");
        assert!(error.contains("PUBACK 0x87"), "{error}");
        participant.dispose().await;
    }

    script.dispose();
}

fn topic(tokens: &[&str]) -> Vec<String> {
    tokens.iter().map(|token| (*token).to_owned()).collect()
}

fn inbox() -> Vec<String> {
    topic(&["bead", "i", ID])
}

fn name() -> Vec<String> {
    topic(&["bead", "s", "interop"])
}

async fn script() -> MqttScript {
    MqttScript::new(&MqttScriptOptions::default())
        .await
        .unwrap()
}

/// The options of an adapter of `ID` to `script`, its password `PASSWORD`.
fn options_of(script: &MqttScript) -> MqttBrokerAdapterOptions {
    let mut options = MqttBrokerAdapterOptions::new(script.url(), ID);

    options.password = Some(PASSWORD.to_owned());

    options
}

fn adapter_of(options: &MqttBrokerAdapterOptions) -> MqttBrokerAdapter {
    MqttBrokerAdapter::new(options).unwrap()
}

fn group(name: &str) -> BrokerSubscription {
    BrokerSubscription {
        group: Some(name.to_owned()),
        signal: None,
    }
}

fn publication(topic: Vec<String>, payload: &[u8]) -> BrokerPublication {
    BrokerPublication::new(topic, Bytes::copy_from_slice(payload))
}

fn message_of(error: &BrokerError) -> String {
    error.to_string()
}

/// `adapter` started, its link the script's next, answered by `answer`.
async fn link_up(
    (adapter, script): (&MqttBrokerAdapter, &MqttScript),
    (answer, will): (&Connack, Option<BrokerPublication>),
) -> ScriptedLink {
    let starting = adapter.start(BrokerStart { will, signal: None });
    let link = script.link(PATIENCE).await.unwrap();

    link.send(connack(answer));
    starting.await.unwrap();

    link
}

/// A SUBACK of `code` to the next SUBSCRIBE `link` reads, which it gives back.
async fn suback_of(link: &ScriptedLink, code: u8) -> Scripted {
    let subscribe = link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

    link.send(suback(subscribe.identifier(), code));

    subscribe
}

/// `stopping` settled, each UNSUBSCRIBE `link` reads meanwhile answered by an UNSUBACK of 0x00; the
/// filters they named, in their order.
async fn unsubacked_of(link: &ScriptedLink, stopping: BoxFuture<()>) -> Vec<String> {
    let stopping = spawn(stopping);
    let mut filters = Vec::new();

    while !stopping.is_finished() {
        if let Ok(unsubscribe) = link
            .next(Some(Kind::Unsubscribe), Duration::from_millis(20))
            .await
        {
            filters.extend(unsubscribe.filters());
            link.send(unsuback(unsubscribe.identifier(), 0));
        }
    }

    stopping.await.unwrap();

    filters
}

/// The messages and the downs an adapter tells, as they come.
#[derive(Default)]
pub(in crate::mqtt) struct Heard {
    messages: Mutex<Vec<BrokerMessage>>,
    downs: Mutex<Vec<BrokerDown>>,
}

impl BrokerListener for Heard {
    fn on_message(&self, message: &BrokerMessage) {
        self.messages.lock().unwrap().push(message.clone());
    }

    fn on_down(&self, down: BrokerDown) {
        self.downs.lock().unwrap().push(down);
    }
}

impl Heard {
    pub(in crate::mqtt) fn messages(&self) -> Vec<BrokerMessage> {
        self.messages.lock().unwrap().clone()
    }

    pub(in crate::mqtt) fn downs(&self) -> Vec<BrokerDown> {
        self.downs.lock().unwrap().clone()
    }
}

// a listener that, as its link goes down, polls once a publication its link holds: whether it had
// failed before that down was told
#[derive(Default)]
struct FailedFirst {
    held: Mutex<Option<BoxFuture<Result<BrokerPublished, BrokerError>>>>,
    failed: Mutex<Vec<bool>>,
}

impl BrokerListener for FailedFirst {
    fn on_down(&self, _down: BrokerDown) {
        if let Some(held) = self.held.lock().unwrap().as_mut() {
            let is_failed = held
                .as_mut()
                .poll(&mut core::task::Context::from_waker(
                    core::task::Waker::noop(),
                ))
                .is_ready();

            self.failed.lock().unwrap().push(is_failed);
        }
    }
}

fn heard_of(adapter: &MqttBrokerAdapter) -> Arc<Heard> {
    let heard = Arc::new(Heard::default());

    adapter.listen(Arc::<Heard>::clone(&heard));

    heard
}

/// Polls `is_done` on the real clock until it holds, within five seconds.
async fn until<F: Fn() -> bool>(is_done: F) {
    let started = Instant::now();

    while !is_done() && started.elapsed() < PATIENCE {
        rest(Duration::from_millis(5)).await;
    }
}

fn down(is_taken_over: bool) -> BrokerDown {
    BrokerDown::new(is_taken_over)
}

/// A provider that hands what `answer` gives, counting each ask.
fn provider_of<F>(answer: F) -> CredentialProvider
where
    F: Fn(CancellationToken) -> BoxFuture<Result<String, CredentialProviderError>>
        + Send
        + Sync
        + 'static,
{
    Arc::new(answer)
}

fn kinds_of(link: &ScriptedLink) -> Vec<Kind> {
    link.kinds()
}

fn sent_of(link: &ScriptedLink) -> Vec<Scripted> {
    link.of(Kind::Publish)
}

fn payloads_of(packets: &[Scripted]) -> Vec<u8> {
    packets
        .iter()
        .filter_map(|packet| packet.publish()?.payload.first().copied())
        .collect()
}

// ── Its link ─────────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn keeps_its_participant_id_as_its_client_identifier_whatever_its_url_query_names() {
    let script = script().await;

    for host in ["localhost", "127.0.0.1"] {
        for query in ["clientId=query-id", "clientId=", "clientId=a&clientId=b"] {
            let mut options = options_of(&script);

            options.url = format!("{}?{query}", script.url().replace("127.0.0.1", host));
            let adapter = adapter_of(&options);
            let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

            assert_eq!(link.connect().client_identifier, ID);
            assert_eq!(link.connect().user_name.as_deref(), Some(ID));
            adapter.stop().await;
            websocket::identity_over(host, &format!("{query}&token=x")).await;
        }
    }
}

#[tokio::test]
async fn starts_over_a_websocket_to_the_ipv6_loopback_its_request_keeping_its_path_and_query() {
    if TcpListener::bind("[::1]:0").await.is_err() {
        eprintln!("no IPv6 loopback");
        return;
    }

    websocket::identity_over("[::1]", "token=x").await;
}

#[tokio::test]
async fn sets_aside_the_spaces_and_tabs_at_either_end_of_an_mqtt_5_url() {
    let script = script().await;

    for url in [
        format!(" {}", script.url()),
        format!("\t{}", script.url()),
        format!("{} ", script.url()),
        format!("{}\t", script.url()),
    ] {
        assert_eq!(
            crate::mqtt::link::address_of(&url).unwrap().host,
            "127.0.0.1"
        );
        let adapter = adapter_of(&MqttBrokerAdapterOptions::new(url, ID));
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

        assert_eq!(link.connect().client_identifier, ID);
        assert_eq!(link.connect().user_name.as_deref(), Some(ID));
        adapter.stop().await;
    }
}

// The raw CONNECT, before a decoder supplies defaults for absent properties.
async fn connect_bytes_on(socket: &mut tokio::net::TcpStream) -> Vec<u8> {
    let mut header = [0; 2];

    crate::testing::patience(PATIENCE, socket.read_exact(&mut header))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(header[0], 0x10);
    assert!(header[1] < 128);
    let mut body = vec![0; usize::from(header[1])];

    crate::testing::patience(PATIENCE, socket.read_exact(&mut body))
        .await
        .unwrap()
        .unwrap();

    [header.as_slice(), body.as_slice()].concat()
}

/// `adapter` stopped, `socket`, its broker's end, read to its end and then ended, as Mosquitto does.
async fn stopped_on(adapter: &MqttBrokerAdapter, socket: &mut tokio::net::TcpStream) {
    let stopping = spawn(adapter.stop());

    crate::testing::patience(PATIENCE, socket.read_to_end(&mut Vec::new()))
        .await
        .unwrap()
        .unwrap();
    socket.shutdown().await.unwrap();
    crate::testing::patience(PATIENCE, stopping)
        .await
        .unwrap()
        .unwrap();
}

fn assert_connect_identity(bytes: &[u8]) {
    let at = 13 + usize::from(bytes[12]);
    let client = &bytes[at..];
    let length = usize::from(u16::from_be_bytes([client[0], client[1]]));

    assert_eq!(&client[2..][..length], ID.as_bytes());
    let user = &client[2..][length..];
    let length = usize::from(u16::from_be_bytes([user[0], user[1]]));

    assert_eq!(&user[2..][..length], ID.as_bytes());
}

#[tokio::test]
async fn leaves_out_the_connect_properties_whose_value_is_0() {
    use std::collections::BTreeMap;

    use crate::testing::{hexadecimal, vectors};

    let cases: Vec<serde_json::Value> = vectors::of("mqttConnect").unwrap();

    for vector in cases {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let id = vector["id"].as_str().unwrap();
        let mut options = MqttBrokerAdapterOptions::new(format!("mqtt://127.0.0.1:{port}"), id);

        options.keep_alive = Some(Duration::from_secs(vector["keepAlive"].as_u64().unwrap()));
        options.maximum_packet_size =
            Some(u32::try_from(vector["maximumPacketSize"].as_u64().unwrap()).unwrap());
        let adapter = adapter_of(&options);
        let will = vector.get("will").map(|will| {
            publication(
                will["topic"]
                    .as_str()
                    .unwrap()
                    .split('/')
                    .map(ToOwned::to_owned)
                    .collect(),
                &hexadecimal::bytes_of(will["payload"].as_str().unwrap()).unwrap(),
            )
        });
        let starting = adapter.start(BrokerStart {
            will,
            ..BrokerStart::default()
        });
        let (mut socket, _) = crate::testing::patience(PATIENCE, listener.accept())
            .await
            .unwrap()
            .unwrap();
        let bytes = connect_bytes_on(&mut socket).await;

        socket
            .write_all(&connack(&Connack::default()))
            .await
            .unwrap();
        starting.await.unwrap();
        assert_eq!(
            &bytes[..2],
            hexadecimal::bytes_of(vector["fixedHeader"].as_str().unwrap()).unwrap()
        );
        assert_eq!(bytes.len(), 2 + usize::from(bytes[1]));
        assert_eq!(
            &bytes[9..10],
            hexadecimal::bytes_of(vector["connectFlags"].as_str().unwrap()).unwrap()
        );
        let mut properties = BTreeMap::new();
        let end = 13 + usize::from(bytes[12]);
        let mut at = 13;

        while at < end {
            let identifier = bytes[at];
            let length = match identifier {
                0x21 => 2,
                0x27 => 4,
                other => panic!("unexpected CONNECT property {other:02x}"),
            };

            assert!(
                properties
                    .insert(identifier, bytes[at + 1..at + 1 + length].to_vec())
                    .is_none()
            );
            at += 1 + length;
        }

        assert_eq!(at, end);
        let expected: BTreeMap<u8, Vec<u8>> = vector["properties"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(key, value)| {
                (
                    u8::from_str_radix(key, 16).unwrap(),
                    hexadecimal::bytes_of(value.as_str().unwrap()).unwrap(),
                )
            })
            .collect();

        assert_eq!(properties, expected);
        let after_id = end + 2 + usize::from(u16::from_be_bytes([bytes[end], bytes[end + 1]]));

        assert_eq!(&bytes[end + 2..after_id], id.as_bytes());
        if vector.get("will").is_none() {
            assert!(vector.get("willProperties").is_none());
            assert_eq!(
                usize::from(u16::from_be_bytes([bytes[after_id], bytes[after_id + 1]])),
                id.len()
            );
            assert_eq!(&bytes[after_id + 2..], id.as_bytes());
        } else {
            assert_eq!(bytes[after_id], 0);
            assert_eq!(
                &bytes[after_id + 1..after_id + 1 + usize::from(bytes[after_id])],
                hexadecimal::bytes_of(vector["willProperties"].as_str().unwrap()).unwrap()
            );
        }
        stopped_on(&adapter, &mut socket).await;
    }
}

#[tokio::test]
async fn refuses_an_mqtt_5_id_that_is_no_token() {
    for id in [
        String::new(),
        "a\0b".to_owned(),
        String::from_utf8(vec![b'a'; 65]).unwrap(),
        String::from_utf8(vec![b'a'; 65_536]).unwrap(),
        "a.b".to_owned(),
        "é".to_owned(),
        "a b".to_owned(),
    ] {
        assert_eq!(
            refusal_of(&MqttBrokerAdapterOptions::new("mqtt://127.0.0.1", id)).unwrap(),
            "an MQTT 5 adapter's id is its Client Identifier, a token of base64url's alphabet, 1 to 64 characters"
        );
    }
    for id in [
        "ada".to_owned(),
        String::from_utf8(vec![b'a'; 64]).unwrap(),
        "A-_0".to_owned(),
    ] {
        let adapter = adapter_of(&MqttBrokerAdapterOptions::new("mqtt://127.0.0.1", &id));

        assert_eq!(adapter.id(), id);
        adapter.stop().await;
    }
}

#[tokio::test]
async fn refuses_an_mqtt_5_url_in_words_that_name_nothing_of_it() {
    const WORDS: &str =
        "an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host";

    for url in [
        "http://sentinel.example/p?token=sentinel#sentinel",
        "unknown://sentinel.example/",
        "sentinel.example:1883",
        "localhost:1883",
        "ada:pw＠sentinel.example",
        "mqtt:127.0.0.1",
        "mqtt:/127.0.0.1",
        "mqtt://",
        "ws:sentinel.example/mqtt?token=sentinel",
        "ws:/sentinel.example/mqtt?token=sentinel",
        "ws:///sentinel.example/mqtt",
        r"ws:\\sentinel.example\mqtt",
        r"ws://sentinel.example\mqtt",
        r"ws://sentinel.example/mqtt?token=a\sentinel",
        "mqtt://sentinel.example:0",
        "ws://sentinel.example:0/mqtt",
        "mqtt://sentinel.example:+1883",
        "mqtt://sentinel.example:65536",
        "mqtt://[::1]junk?token=sentinel",
        "mqtt://sentinel.123/",
    ] {
        let error = MqttBrokerAdapter::new(&MqttBrokerAdapterOptions::new(url, ID)).unwrap_err();

        assert_eq!(error.message(), WORDS, "{url}");
        assert!(!error.message().contains("sentinel"));
        assert!(std::error::Error::source(&error).is_none());
    }

    for url in [
        "mqtt://sentinel.example/?token=sentinel",
        "ws://sentinel.example/?token=sentinel",
    ] {
        let mut options = MqttBrokerAdapterOptions::new(url, ID);

        options.tls = Some(tls::pki_client().unwrap());
        assert_eq!(
            refusal_of(&options).unwrap(),
            "an adapter's tls is carried over mqtts or wss"
        );
    }

    let listener = TcpListener::bind("127.0.0.1:1883").await.unwrap();

    for url in ["mqtt://127.0.0.1:01883", "mqtt://127.0.0.1:"] {
        let adapter = adapter_of(&MqttBrokerAdapterOptions::new(url, ID));
        let starting = adapter.start(BrokerStart::default());
        let (mut socket, _) = crate::testing::patience(PATIENCE, listener.accept())
            .await
            .unwrap()
            .unwrap();

        assert_connect_identity(&connect_bytes_on(&mut socket).await);
        socket
            .write_all(&connack(&Connack::default()))
            .await
            .unwrap();
        starting.await.unwrap();
        stopped_on(&adapter, &mut socket).await;
    }

    // * mqtts that names no port dials 8883 (spec 15.26; MQTT 5.0 §4.2): its TLS ClientHello
    // comes there
    let secured = TcpListener::bind("127.0.0.1:8883").await.unwrap();
    let mut options = MqttBrokerAdapterOptions::new("mqtts://127.0.0.1:", ID);

    options.tls = Some(tls::pki_client().unwrap());

    let adapter = adapter_of(&options);
    let starting = adapter.start(BrokerStart::default());
    let (mut socket, _) = crate::testing::patience(PATIENCE, secured.accept())
        .await
        .unwrap()
        .unwrap();
    let mut first = [0_u8; 1];

    socket.read_exact(&mut first).await.unwrap();
    assert_eq!(first, [0x16], "a TLS handshake on 8883");
    drop(socket);
    adapter.stop().await;
    drop(starting);
}

#[tokio::test]
async fn refuses_simultaneous_invalid_mqtt_options_in_one_order() {
    let asked = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&asked);
    let mut options =
        MqttBrokerAdapterOptions::new("ftp://user@sentinel.example:0/?token=sentinel", "");

    options.keep_alive = Some(Duration::ZERO);
    options.connect_timeout = Some(Duration::ZERO);
    options.maximum_packet_size = Some(0);
    let mut tls = tls::pki_client().unwrap();

    tls.key = None;
    options.tls = Some(tls);
    options.password = Some(String::new());
    options.password_provider = Some(provider_of(move |_| {
        counted.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(PASSWORD.to_owned()) })
    }));
    let mut rows = vec![(options.clone(), "keepAlive", false)];

    options.keep_alive = Some(Duration::from_secs(1));
    rows.push((options.clone(), "connectTimeout", false));
    options.connect_timeout = Some(Duration::from_secs(1));
    rows.push((options.clone(), "an MQTT 5 adapter's id is its Client Identifier, a token of base64url's alphabet, 1 to 64 characters", true));
    options.id = ID.to_owned();
    rows.push((options.clone(), "maximumPacketSize", false));
    options.maximum_packet_size = Some(2_048);
    rows.push((
        options.clone(),
        "a broker's URL holds no user information: its id is its user, and its password its own",
        true,
    ));
    options.url = "mqtt://sentinel.123:0".to_owned();
    rows.push((
        options.clone(),
        "an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host",
        true,
    ));
    options.url = "mqtt://127.0.0.1".to_owned();
    rows.push((
        options.clone(),
        "an adapter's tls is carried over mqtts or wss",
        true,
    ));
    options.url = "mqtts://127.0.0.1".to_owned();
    rows.push((
        options.clone(),
        "a TLS client certificate is given with its key, and a key with its certificate",
        true,
    ));
    options.tls = Some(tls::pki_client().unwrap());
    rows.push((
        options.clone(),
        "a link takes a password or a password provider, not both",
        true,
    ));
    options.password_provider = None;
    rows.push((
        options.clone(),
        "a link authenticates by its client certificate or by a password, not both",
        true,
    ));
    options.tls = None;
    rows.push((
        options.clone(),
        "a password is a non-empty string holding no NUL",
        true,
    ));
    options.password = Some(PASSWORD.to_owned());
    options.url = "mqtt://broker.example".to_owned();
    rows.push((options.clone(), "a password crosses off the machine under TLS or over a leg secured elsewhere: link over mqtts or wss, or to a host on the loopback, or say its leg is secured elsewhere", true));

    for (options, expected, exact) in rows {
        let error = refusal_of(&options).unwrap();

        if exact {
            assert_eq!(error, expected);
        } else {
            assert!(error.contains(expected), "{error}");
        }
    }

    options.secured_elsewhere = Some(true);
    let adapter = adapter_of(&options);

    assert_eq!(asked.load(Ordering::SeqCst), 0);
    adapter.stop().await;
}

// spec 15.26
#[tokio::test]
async fn connects_a_link_that_keeps_no_session_its_id_its_client_identifier_its_password_under_its_id_or_none_under_a_certificate_topic_alias_maximum_0_its_maximum_packet_size_and_its_keep_alive()
 {
    let script = script().await;
    let asked = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&asked);
    let mut options = MqttBrokerAdapterOptions::new(script.url(), ID);

    options.keep_alive = Some(Duration::from_millis(1_500));
    options.maximum_packet_size = Some(2_048);
    options.password_provider = Some(provider_of(move |_signal| {
        let asked = counted.fetch_add(1, Ordering::SeqCst).saturating_add(1);

        Box::pin(async move { Ok(format!("{PASSWORD}-{asked}")) })
    }));

    let adapter = adapter_of(&options);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let connect = link.connect();

    assert!(connect.clean_start, "Clean Start");
    assert_eq!(connect.client_identifier, ID, "its id");
    assert_eq!(connect.keep_alive, 2, "its Keep Alive, rounded up");
    assert_eq!(
        connect.maximum_packet_size,
        Some(2_048),
        "its Maximum Packet Size"
    );
    assert_eq!(connect.receive_maximum, Some(65_535), "its Receive Maximum");
    assert_eq!(connect.topic_alias_maximum, None, "its Topic Alias Maximum");
    assert_eq!(connect.protocol_level, 5, "MQTT 5");
    assert_eq!(connect.user_name.as_deref(), Some(ID), "its User Name");
    assert_eq!(
        connect.password.as_deref(),
        Some(format!("{PASSWORD}-1").as_bytes()),
        "its Password"
    );
    assert_eq!(
        connect.session_expiry_interval.unwrap_or_default(),
        0,
        "no session kept"
    );
    assert_eq!(adapter.transport_type(), TRANSPORT_MQTT, "its type");
    adapter.stop().await;

    // * a password asked at each link's start, renewed with each incarnation
    let again = link_up((&adapter, &script), (&Connack::default(), None)).await;

    assert_eq!(
        again.connect().password.as_deref(),
        Some(format!("{PASSWORD}-2").as_bytes()),
        "renewed"
    );
    adapter.stop().await;

    // under a client certificate its broker ties to its id, which its broker requires, over TLS:
    // neither User Name nor Password
    let secured_options = MqttScriptOptions {
        tls: Some(tls::pki_server_config(&tls::PkiServerOptions::default()).unwrap()),
        ..MqttScriptOptions::default()
    };

    let secured = MqttScript::new(&secured_options).await.unwrap();
    let mut certified = MqttBrokerAdapterOptions::new(secured.url(), ID);

    certified.tls = Some(tls::pki_client().unwrap());

    let certified = adapter_of(&certified);
    let bare = link_up((&certified, &secured), (&Connack::default(), None)).await;

    assert_eq!(bare.connect().client_identifier, ID, "its id");
    assert_eq!(bare.connect().user_name, None, "no User Name");
    assert_eq!(bare.connect().password, None, "no Password");
    assert!(certified.is_secure(), "secure");
    certified.stop().await;

    // * under the authorities alone, its broker judged by them: its User Name and its Password
    let trusting_options = MqttScriptOptions {
        tls: Some(
            tls::pki_server_config(&tls::PkiServerOptions {
                requires_certificate: Some(false),
                ..tls::PkiServerOptions::default()
            })
            .unwrap(),
        ),
        ..MqttScriptOptions::default()
    };
    let trusting_script = MqttScript::new(&trusting_options).await.unwrap();
    let mut trusting = MqttBrokerAdapterOptions::new(trusting_script.url(), ID);

    trusting.password = Some(PASSWORD.to_owned());
    trusting.tls = Some(TlsOptions {
        authorities: Some(tls::pki("root.pem").unwrap()),
        ..TlsOptions::default()
    });

    let trusting = adapter_of(&trusting);
    let named = link_up((&trusting, &trusting_script), (&Connack::default(), None)).await;

    assert_eq!(
        named.connect().user_name.as_deref(),
        Some(ID),
        "its User Name"
    );
    assert_eq!(
        named.connect().password.as_deref(),
        Some(PASSWORD.as_bytes()),
        "its Password"
    );
    assert!(trusting.is_secure(), "secure");
    trusting.stop().await;

    // a certificate in the clear is refused as it is built
    let mut clear = MqttBrokerAdapterOptions::new(script.url(), ID);

    clear.tls = Some(tls::pki_client().unwrap());

    let refused = MqttBrokerAdapter::new(&clear).unwrap_err();

    assert!(
        refused
            .message()
            .contains("an adapter's tls is carried over mqtts or wss"),
        "{refused}"
    );
}

#[tokio::test]
async fn fails_its_start_on_a_refusing_connack_naming_its_code_and_its_mqtt_5_name() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);

    for (code, name) in [
        (0x80, Some("Unspecified error")),
        (0x81, Some("Malformed Packet")),
        (0x82, Some("Protocol Error")),
        (0x83, Some("Implementation specific error")),
        (0x84, Some("Unsupported Protocol Version")),
        (0x85, Some("Client Identifier not valid")),
        (0x86, Some("Bad User Name or Password")),
        (0x87, Some("Not authorized")),
        (0x88, Some("Server unavailable")),
        (0x89, Some("Server busy")),
        (0x8A, Some("Banned")),
        (0x8C, Some("Bad authentication method")),
        (0x90, Some("Topic Name invalid")),
        (0x95, Some("Packet too large")),
        (0x97, Some("Quota exceeded")),
        (0x99, Some("Payload format invalid")),
        (0x9A, Some("Retain not supported")),
        (0x9B, Some("QoS not supported")),
        (0x9C, Some("Use another server")),
        (0x9D, Some("Server moved")),
        (0x9F, Some("Connection rate exceeded")),
        (0x01, None),
    ] {
        let starting = adapter.start(BrokerStart::default());
        let link = script.link(PATIENCE).await.unwrap();

        link.send(connack(&Connack {
            reason_code: code,
            ..Connack::default()
        }));
        let reason = name.map_or_else(
            || format!("0x{code:02X}"),
            |name| format!("0x{code:02X}, {name}"),
        );
        let failed = starting.await.unwrap_err();

        assert_eq!(
            message_of(&failed),
            format!("its broker refused the link of ada: CONNACK {reason}"),
            "its code and name"
        );
        assert!(!adapter.is_linked(), "not linked");
        assert!(link.closed(PATIENCE).await, "closed");
        assert_eq!(link.kinds(), vec![Kind::Connect], "no DISCONNECT");
    }

    assert_eq!(heard.downs(), Vec::new(), "no down");
}

// spec 15.26
#[tokio::test]
async fn fails_its_start_on_a_connack_whose_maximum_qos_is_0_naming_it() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();

    link.send(connack(&Connack {
        maximum_qos: Some(0),
        ..Connack::default()
    }));

    let failed = starting.await.unwrap_err();

    assert_eq!(
        message_of(&failed),
        "the broker of ada says Maximum QoS 0, and its link is of QoS 1"
    );
    assert_eq!(heard.downs(), Vec::new(), "no down");

    // * a start that fails sends nothing: no DISCONNECT
    assert!(link.closed(PATIENCE).await, "closed");
    assert_eq!(link.kinds(), vec![Kind::Connect], "no DISCONNECT");

    // a CONNACK that refuses fails it too, naming its reason
    let starting = adapter.start(BrokerStart::default());
    let refused = script.link(PATIENCE).await.unwrap();

    refused.send(connack(&Connack {
        reason_code: 0x86,
        ..Connack::default()
    }));

    let failed = starting.await.unwrap_err();

    assert!(
        message_of(&failed).contains("CONNACK 0x86, Bad User Name or Password"),
        "{failed}"
    );

    // and so does no CONNACK within its connect timeout
    let mut options = options_of(&script);

    options.connect_timeout = Some(Duration::from_millis(200));

    let waiting = adapter_of(&options);
    let failed = waiting.start(BrokerStart::default()).await.unwrap_err();

    assert!(
        message_of(&failed).contains("no CONNACK within 200 ms"),
        "{failed}"
    );
}

#[tokio::test]
async fn fails_its_start_where_its_broker_cannot_be_reached_over_tcp_tls_or_a_websocket_naming_why()
{
    // a port no one listens on
    let closed = crate::testing::closed_port::closed_port().unwrap();
    let port = closed.port();

    for url in [
        format!("mqtt://127.0.0.1:{port}"),
        format!("mqtts://127.0.0.1:{port}"),
        format!("ws://127.0.0.1:{port}/mqtt"),
        format!("wss://127.0.0.1:{port}/mqtt"),
    ] {
        let mut options = MqttBrokerAdapterOptions::new(&url, ID);

        options.password = Some(PASSWORD.to_owned());
        options.connect_timeout = Some(Duration::from_secs(1));

        let adapter = adapter_of(&options);
        let heard = heard_of(&adapter);
        let failed = message_of(&adapter.start(BrokerStart::default()).await.unwrap_err());

        assert!(
            failed.starts_with("the link of ada ended before its CONNACK")
                || failed.starts_with("the link of ada had no CONNACK within 1000 ms"),
            "{url}: {failed}"
        );
        assert!(!adapter.is_linked(), "{url}: not linked");
        assert_eq!(heard.downs(), Vec::new(), "{url}: no down");
    }
}

// an adapter of `url` whose resolver answers 192.0.2.7 and records each name it is asked
fn resolving_adapter(url: &str, asked: &Arc<Mutex<Vec<String>>>) -> MqttBrokerAdapter {
    let mut options = MqttBrokerAdapterOptions::new(url, ID);

    options.password = Some(PASSWORD.to_owned());

    MqttBrokerAdapter::resolving(Some(recording(asked)), &options).unwrap()
}

// what `future` gives, within patience
async fn within<T, F: Future<Output = T>>(future: F) -> T {
    crate::testing::patience(PATIENCE, future)
        .await
        .expect("what was waited for, within patience")
}

// the port of a raw listener on 127.0.0.1, which answers nothing, and the first bytes a link to a
// localhost name on it writes, of `scheme` and `path`, its adapter's resolver never asked
async fn first_bytes_by_a_localhost_name((scheme, path): (&str, &str)) -> (u16, Vec<u8>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked: Arc<Mutex<Vec<String>>> = Arc::default();
    let adapter = resolving_adapter(
        &format!("{scheme}://bead-probe.localhost:{port}{path}"),
        &asked,
    );
    let starting = adapter.start(BrokerStart::default());
    let (mut socket, _) = within(listener.accept()).await.unwrap();
    let mut read = vec![0_u8; 256];
    let count = within(socket.read(&mut read)).await.unwrap();

    read.truncate(count);
    drop(socket);
    within(adapter.stop()).await;
    drop(starting);
    assert_eq!(*asked.lock().unwrap(), Vec::<String>::new(), "none asked");

    (port, read)
}

// spec 13.4.2
#[tokio::test]
async fn reaches_a_localhost_name_on_the_loopback_whatever_the_platforms_resolver_answers_over_tcp()
{
    let (_, read) = first_bytes_by_a_localhost_name(("mqtt", "")).await;

    assert_eq!(read.first(), Some(&0x10), "a CONNECT: {read:?}");
}

// spec 13.4.2
#[tokio::test]
async fn reaches_a_localhost_name_on_the_loopback_whatever_the_platforms_resolver_answers_over_a_websocket()
 {
    let (port, read) = first_bytes_by_a_localhost_name(("ws", "/mqtt")).await;
    let head = String::from_utf8_lossy(&read);

    assert!(
        head.starts_with("GET /mqtt HTTP/1.1\r\n"),
        "an upgrade: {head}"
    );
    assert!(
        head.contains(&format!("Host: bead-probe.localhost:{port}\r\n")),
        "its name kept: {head}"
    );
}

// spec 13.4.2
#[tokio::test]
async fn connects_a_host_written_127_0_0_1_or_127_1_to_the_loopback_asking_no_resolver_and_names_it_127_0_0_1()
 {
    for (scheme, host, path) in [
        ("mqtt", "127.0.0.1.", ""),
        ("mqtt", "127.1", ""),
        ("ws", "127.0.0.1.", "/mqtt"),
        ("ws", "127.1", "/mqtt"),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let adapter = resolving_adapter(&format!("{scheme}://{host}:{port}{path}"), &asked);
        let starting = adapter.start(BrokerStart::default());
        let (mut socket, _) = within(listener.accept()).await.unwrap();
        let mut read = vec![0_u8; 256];
        let count = within(socket.read(&mut read)).await.unwrap();
        let head = String::from_utf8_lossy(&read[..count]).into_owned();

        drop(socket);
        within(adapter.stop()).await;
        drop(starting);

        if scheme == "ws" {
            assert!(
                head.contains(&format!("Host: 127.0.0.1:{port}\r\n")),
                "{scheme}://{host}: named 127.0.0.1: {head}"
            );
        } else {
            assert_eq!(read.first(), Some(&0x10), "{scheme}://{host}: a CONNECT");
        }

        assert_eq!(
            *asked.lock().unwrap(),
            Vec::<String>::new(),
            "{scheme}://{host}: none asked"
        );
    }
}

// spec 13.4
#[tokio::test]
async fn refuses_a_host_the_url_standard_fails_on_foo_123_or_x_20_localhost_before_any_socket_opens()
 {
    for url in [
        "mqtt://foo.123:1883",
        "mqtts://foo.123",
        "ws://x%20.localhost:9001/mqtt",
        "mqtt://x%20.localhost",
    ] {
        assert!(
            MqttBrokerAdapter::new(&MqttBrokerAdapterOptions::new(url, ID)).is_err(),
            "{url}: refused as it is built"
        );
    }
}

// spec 13.4, 15.26: a host the parser reads outside a host name, refused in the URL's words
#[tokio::test]
async fn refuses_an_mqtt_5_url_whose_host_is_no_host_name_as_it_is_built_as_a_example() {
    const WORDS: &str =
        "an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host";
    let past_63 = format!(
        "{}.example",
        core::iter::repeat_n('a', 64).collect::<String>()
    );

    for scheme in ["mqtt", "mqtts", "ws", "wss"] {
        for host in ["-a.example", past_63.as_str()] {
            let url = format!("{scheme}://{host}/");
            let error = MqttBrokerAdapter::new(&MqttBrokerAdapterOptions::new(&url, ID))
                .expect_err("a host no host name holds");

            assert_eq!(error.message(), WORDS, "{url}");
            assert!(
                std::error::Error::source(&error).is_none(),
                "{url}: no cause"
            );
        }
    }
}

#[tokio::test]
async fn fails_its_start_over_tls_where_its_brokers_certificate_chains_to_no_authority_it_trusts() {
    let secured_options = MqttScriptOptions {
        tls: Some(
            tls::pki_server_config(&tls::PkiServerOptions {
                requires_certificate: Some(false),
                ..tls::PkiServerOptions::default()
            })
            .unwrap(),
        ),
        ..MqttScriptOptions::default()
    };

    let secured = MqttScript::new(&secured_options).await.unwrap();
    let mut options = MqttBrokerAdapterOptions::new(secured.url(), ID);
    // * the stranger root alone, in place of the platform's: the broker's chains to the root
    options.tls = Some(TlsOptions {
        authorities: Some(tls::pki("stranger-root.pem").unwrap()),
        ..TlsOptions::default()
    });

    let untrusting = adapter_of(&options);
    let failed = untrusting.start(BrokerStart::default()).await.unwrap_err();

    assert!(
        message_of(&failed).contains("the link of ada ended before its CONNACK"),
        "{failed}"
    );
    // * no CONNECT went: its broker's certificate was refused before it
    assert!(
        secured.link(Duration::from_millis(200)).await.is_err(),
        "no link came"
    );
}

// spec 15.39
#[tokio::test]
async fn links_over_tls_by_a_host_its_brokers_certificate_names_and_fails_its_start_by_one_it_does_not()
 {
    let trusting = TlsOptions {
        authorities: Some(tls::pki("root.pem").unwrap()),
        ..TlsOptions::default()
    };

    // * each leaf names one host alone, which takes it, and the other host of the same script
    // refuses it
    for (leaf, named, other) in [
        (tls::PkiLeaf::Named, "localhost", "127.0.0.1"),
        (tls::PkiLeaf::Addressed, "127.0.0.1", "localhost"),
    ] {
        let secured_options = MqttScriptOptions {
            tls: Some(
                tls::pki_server_config(&tls::PkiServerOptions {
                    leaf: Some(leaf),
                    requires_certificate: Some(false),
                    ..tls::PkiServerOptions::default()
                })
                .unwrap(),
            ),
            ..MqttScriptOptions::default()
        };
        let secured = MqttScript::new(&secured_options).await.unwrap();
        let port = secured.url().rsplit(':').next().unwrap().to_owned();
        let mut options = MqttBrokerAdapterOptions::new(format!("mqtts://{named}:{port}"), ID);

        options.password = Some(PASSWORD.to_owned());
        options.tls = Some(trusting.clone());

        let taken = adapter_of(&options);

        link_up((&taken, &secured), (&Connack::default(), None)).await;
        assert!(taken.is_secure(), "{named}: secure");
        taken.stop().await;

        let mut options = MqttBrokerAdapterOptions::new(format!("mqtts://{other}:{port}"), ID);

        options.password = Some(PASSWORD.to_owned());
        options.tls = Some(trusting.clone());

        let refused = adapter_of(&options);
        let failed = refused.start(BrokerStart::default()).await.unwrap_err();

        assert!(
            message_of(&failed).contains("the link of ada ended before its CONNACK"),
            "{other}: {failed}"
        );
        // * no CONNECT went: its broker's certificate was refused before it
        assert!(
            secured.link(Duration::from_millis(200)).await.is_err(),
            "{other}: no link came"
        );
    }
}

// an adapter of `url`, trusting the PKI's root, whose resolver answers 127.0.0.1 and records each
// name it is asked
fn loopback_resolving(url: &str, asked: &Arc<Mutex<Vec<String>>>) -> MqttBrokerAdapter {
    let mut options = MqttBrokerAdapterOptions::new(url, ID);

    options.password = Some(PASSWORD.to_owned());
    options.tls = Some(TlsOptions {
        authorities: Some(tls::pki("root.pem").unwrap()),
        ..TlsOptions::default()
    });

    MqttBrokerAdapter::resolving(
        Some(crate::net::racing::recording_loopback(asked)),
        &options,
    )
    .unwrap()
}

// a front under the leaf that names `localhost` alone, asking no client certificate
async fn named_front_to(port: u16) -> tls::TlsFront {
    tls::TlsFront::to(
        port,
        &tls::PkiServerOptions {
            leaf: Some(tls::PkiLeaf::Named),
            requires_certificate: Some(false),
            ..tls::PkiServerOptions::default()
        },
    )
    .await
    .unwrap()
}

// spec 13.4, 15.39; RFC 6066 §3
#[tokio::test]
async fn links_over_tls_naming_its_broker_without_its_final_dot() {
    let script = script().await;
    let port: u16 = script.url().rsplit(':').next().unwrap().parse().unwrap();

    // * `localhost.` is off the loopback, so a resolver is asked, which answers the loopback; the
    // leaf names `localhost` alone, which the handshake checked
    {
        let front = named_front_to(port).await;
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let adapter = loopback_resolving(&format!("mqtts://localhost.:{}", front.port()), &asked);

        link_up((&adapter, &script), (&Connack::default(), None)).await;
        assert_eq!(
            (
                adapter.is_secure(),
                asked.lock().unwrap().clone(),
                front.server_names(),
                front.piped(),
            ),
            (
                true,
                vec!["localhost.".to_owned()],
                vec!["localhost".to_owned()],
                1,
            ),
            "named localhost"
        );
        adapter.stop().await;
    }

    // * a name the leaf does not hold refused on it, the front piping no CONNECT
    {
        let front = named_front_to(port).await;
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let adapter = loopback_resolving(
            &format!("mqtts://other.localhost.:{}", front.port()),
            &asked,
        );
        let failed = adapter.start(BrokerStart::default()).await.unwrap_err();

        within(front.ended(1)).await;
        assert!(
            tls::is_refused_for_its_name(&failed),
            "refused for its name: {failed}"
        );
        assert_eq!(
            (front.server_names(), front.piped()),
            (vec!["other.localhost".to_owned()], 0),
            "no CONNECT piped"
        );
    }
}

// spec 13.4, 15.39; RFC 6066 §3
#[tokio::test]
async fn links_over_a_secure_websocket_naming_its_broker_without_its_final_dot() {
    // * `localhost.` is off the loopback, so a resolver is asked, which answers the loopback; the
    // leaf names `localhost` alone, which the handshake checked
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let front = named_front_to(listener.local_addr().unwrap().port()).await;
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let adapter =
            loopback_resolving(&format!("wss://localhost.:{}/mqtt", front.port()), &asked);
        let (host, linked) = websocket::host_of_a_link_over(listener, &adapter).await;

        assert_eq!(
            (
                linked,
                asked.lock().unwrap().clone(),
                front.server_names(),
                front.piped(),
                host,
            ),
            (
                true,
                vec!["localhost.".to_owned()],
                vec!["localhost".to_owned()],
                1,
                Some(format!("localhost.:{}", front.port())),
            ),
            "named localhost, its Host as read"
        );
    }

    // * a name the leaf does not hold refused on it, the front reading no upgrade
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let front = named_front_to(listener.local_addr().unwrap().port()).await;
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let adapter = loopback_resolving(
            &format!("wss://other.localhost.:{}/mqtt", front.port()),
            &asked,
        );
        let failed = adapter.start(BrokerStart::default()).await.unwrap_err();

        within(front.ended(1)).await;
        assert!(
            tls::is_refused_for_its_name(&failed),
            "refused for its name: {failed}"
        );
        assert_eq!(
            (front.server_names(), front.piped()),
            (vec!["other.localhost".to_owned()], 0),
            "no upgrade piped"
        );
    }
}

// spec 15.26
#[tokio::test]
async fn dates_its_keep_alive_from_the_last_packet_it_wrote_whatever_it_reads_and_takes_a_pingresp_alone_for_the_answer_to_its_pingreq()
 {
    let script = script().await;
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let mut options = options_of(&script);

    options.delivery = Some(BrokerDelivery::AtMostOnce);
    options.keep_alive = Some(Duration::from_secs(2));
    options.clock = Some(Arc::<SteppingClock>::clone(&clock));

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    // * a publication each 1,500 ms, no answer to any: no PINGREQ
    for index in 0..4 {
        rest(Duration::from_millis(20)).await;
        clock.advance(Duration::from_millis(1_500)).await;
        adapter
            .publish(publication(inbox(), &[index]))
            .await
            .unwrap();
    }

    rest(Duration::from_millis(20)).await;
    clock.advance(Duration::from_millis(1_999)).await;
    rest(QUIET).await;
    assert!(link.of(Kind::Pingreq).is_empty(), "no PINGREQ yet");

    // * what it reads dates nothing: a message, then a PINGREQ 2,000 ms after its last write
    link.send(inbox_publish(9));
    until(|| !heard.messages().is_empty()).await;
    clock.advance(Duration::from_millis(1)).await;
    link.next(Some(Kind::Pingreq), PATIENCE).await.unwrap();

    // * a SUBACK is no PINGRESP
    let subscribing = spawn(adapter.subscribe(&inbox(), BrokerSubscription::default()));

    suback_of(&link, 1).await;
    subscribing.await.unwrap().unwrap();
    clock.advance(Duration::from_millis(999)).await;
    rest(QUIET).await;
    assert!(heard.downs().is_empty(), "kept 999 ms on");
    clock.advance(Duration::from_millis(1)).await;
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(heard.downs(), vec![down(false)], "lost once");
    assert!(link.closed(PATIENCE).await, "its network connection closed");
    assert!(!link.kinds().contains(&Kind::Disconnect), "no DISCONNECT");
}

// spec 15.26
#[tokio::test]
async fn counts_its_first_keep_alive_from_its_connect_however_long_its_connack_takes() {
    let script = script().await;
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let mut options = options_of(&script);

    options.keep_alive = Some(Duration::from_secs(2));
    options.clock = Some(Arc::<SteppingClock>::clone(&clock));

    let adapter = adapter_of(&options);
    let starting = adapter.start(BrokerStart {
        will: None,
        signal: None,
    });
    let link = script.link(PATIENCE).await.unwrap();

    rest(Duration::from_millis(20)).await;
    clock.advance(Duration::from_millis(1_500)).await;
    link.send(connack(&Connack::default()));
    starting.await.unwrap();
    clock.advance(Duration::from_millis(499)).await;
    rest(QUIET).await;
    assert!(link.of(Kind::Pingreq).is_empty(), "no PINGREQ yet");
    clock.advance(Duration::from_millis(1)).await;
    link.next(Some(Kind::Pingreq), PATIENCE)
        .await
        .expect("its PINGREQ 2,000 ms after its CONNECT");
}

// spec 15.26
#[tokio::test]
async fn keeps_a_server_keep_alive_shorter_than_its_own_a_pingreq_once_nothing_went_for_that_long()
{
    let script = script().await;
    let mut options = options_of(&script);

    options.keep_alive = Some(Duration::from_secs(30));

    let adapter = adapter_of(&options);
    let link = link_up(
        (&adapter, &script),
        (
            &Connack {
                server_keep_alive: Some(1),
                ..Connack::default()
            },
            None,
        ),
    )
    .await;
    let started = Instant::now();

    link.next(Some(Kind::Pingreq), Duration::from_secs(3))
        .await
        .unwrap();
    assert!(
        started.elapsed() < Duration::from_millis(2_500),
        "within its Server Keep Alive"
    );
    link.send(pingresp());
    adapter.stop().await;
}

// spec 15.26
#[tokio::test]
async fn keeps_its_own_keep_alive_under_a_server_keep_alive_of_0_or_longer_than_its_own() {
    for server_keep_alive in [0, 3] {
        let script = script().await;
        let mut options = options_of(&script);

        options.keep_alive = Some(Duration::from_secs(1));

        let adapter = adapter_of(&options);
        let link = link_up(
            (&adapter, &script),
            (
                &Connack {
                    server_keep_alive: Some(server_keep_alive),
                    ..Connack::default()
                },
                None,
            ),
        )
        .await;
        let started = Instant::now();

        assert_eq!(link.connect().keep_alive, 1, "its CONNECT's Keep Alive");
        // * its own second, neither none under 0 nor the 3 seconds its broker allows
        link.next(Some(Kind::Pingreq), Duration::from_secs(3))
            .await
            .unwrap();
        assert!(
            started.elapsed() < Duration::from_millis(2_500),
            "its PINGREQ within its own Keep Alive under a Server Keep Alive of {server_keep_alive}"
        );
        link.send(pingresp());
        adapter.stop().await;
    }
}

// spec 15.26
#[tokio::test]
async fn runs_a_keep_alive_under_a_second_as_its_connect_announces_it_a_whole_second_rounded_up() {
    use crate::testing::SteppingClock;

    let script = script().await;
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let mut options = options_of(&script);

    options.keep_alive = Some(Duration::from_millis(200));
    options.clock = Some(Arc::<SteppingClock>::clone(&clock));

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    assert_eq!(link.connect().keep_alive, 1, "its CONNECT's Keep Alive");

    // * no PINGREQ before the second its CONNECT announced, on the clock its timers run on
    until(|| clock.dues().contains(&Duration::from_secs(1))).await;
    clock.advance(Duration::from_millis(999)).await;
    assert!(
        link.next(Some(Kind::Pingreq), Duration::from_millis(100))
            .await
            .is_err(),
        "no PINGREQ within 999 ms"
    );
    clock.advance(Duration::from_millis(1)).await;
    link.next(Some(Kind::Pingreq), PATIENCE)
        .await
        .expect("its PINGREQ once a second went");

    // * its PINGRESP awaited half of that second, not half of 200 ms
    clock.advance(Duration::from_millis(499)).await;
    assert!(heard.downs().is_empty(), "kept 499 ms on");
    link.send(pingresp());
    assert_eq!(link.of(Kind::Pingreq).len(), 1, "one PINGREQ");
    adapter.stop().await;
}

// spec 15.26
#[tokio::test]
async fn leaves_a_will_of_its_gone_qos_1_retain_0_and_a_will_delay_interval_of_0_and_stops_with_a_disconnect_of_0x00()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let gone = parcels::encode(&ParcelFields {
        layout: 0xB1,
        kind: 9,
        flags: Some(0),
        opener: "00 00 00 00 00 00 00 00".to_owned(),
        acceptor: "00 00 00 00 00 00 00 00".to_owned(),
        sequence: 0,
        id: Some(ID.to_owned()),
        incarnation: Some("07070707070707070707070707070707".to_owned()),
        bound: None,
        status: None,
        layouts: None,
        credential: None,
        carried: None,
        answers: None,
        code: None,
    })
    .unwrap();
    let link = link_up(
        (&adapter, &script),
        (
            &Connack::default(),
            Some(publication(topic(&["bead", "d", ID]), &gone)),
        ),
    )
    .await;
    let will = link.connect().will.clone().unwrap();

    assert_eq!(
        will.delay, None,
        "a Will Delay Interval of 0 by its absence"
    );
    assert_eq!(will.qos, 1, "QoS 1");
    assert!(!will.retain, "RETAIN 0");
    assert_eq!(will.topic, "bead/d/ada", "its departure");
    assert_eq!(will.payload, gone, "its GONE");

    let heard = heard_of(&adapter);
    // what its stop finds unsettled fails, nothing of it left to a later link
    let pending = spawn(adapter.subscribe(&inbox(), BrokerSubscription::default()));

    link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();
    // * its SUBSCRIBE under way let go before its DISCONNECT
    assert_eq!(
        unsubacked_of(&link, adapter.stop()).await,
        vec!["bead/i/ada".to_owned()],
        "let go"
    );
    assert_eq!(
        message_of(&pending.await.unwrap().unwrap_err()),
        "the link of ada stopped",
        "failed"
    );

    let disconnected = link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap();

    assert_eq!(
        disconnected,
        Scripted::Disconnect { reason: 0 },
        "a DISCONNECT of 0x00"
    );
    assert!(link.closed(PATIENCE).await, "closed");
    assert_eq!(heard.downs(), Vec::new(), "no down");
}

// spec 15.21
#[tokio::test]
async fn ends_a_participants_link_with_a_disconnect_of_0x00_when_its_stop_meets_its_inboxs_subscribe()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let options = BrokerParticipantOptions {
        heartbeat: Some(NEVER),
        ..BrokerParticipantOptions::default()
    };

    let participant = BrokerParticipant::new(Arc::new(adapter), &options).unwrap();
    let starting = spawn(participant.start());
    let link = script.link(PATIENCE).await.unwrap();

    link.send(connack(&Connack::default()));
    // * its inbox's SUBSCRIBE left unanswered: its adapter's stop ends it, no signal of the stop
    link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();
    assert_eq!(
        unsubacked_of(&link, participant.stop()).await,
        vec!["bead/i/ada".to_owned()],
        "let go"
    );
    assert_eq!(
        message_of(&starting.await.unwrap().unwrap_err()),
        "the participant ada stopped as it started",
        "its start ended"
    );
    assert_eq!(
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0 },
        "a DISCONNECT of 0x00"
    );
    assert!(link.closed(PATIENCE).await, "closed");
    assert_eq!(
        kinds_of(&link),
        vec![
            Kind::Connect,
            Kind::Subscribe,
            Kind::Unsubscribe,
            Kind::Disconnect
        ],
        "its packets"
    );
}

/// An OPEN of bob's to `interop` for each of `openers`, each ACCEPT its participant answers
/// acknowledged: a connection half-open of each.
async fn half_opened(link: &ScriptedLink, openers: u8) {
    for opener in 1..=openers {
        let open = parcels::encode(&ParcelFields {
            layout: 0xB1,
            kind: 1,
            flags: Some(0),
            opener: format!("00 00 00 00 00 00 00 {opener:02X}"),
            acceptor: "00 00 00 00 00 00 00 00".to_owned(),
            sequence: 1,
            id: Some("bob".to_owned()),
            incarnation: Some("00000000000000000000000000000B0B".to_owned()),
            bound: Some(65_536),
            status: None,
            layouts: None,
            credential: None,
            carried: None,
            answers: None,
            code: None,
        })
        .unwrap();

        link.send(publish(&Publish {
            topic: "bead/s/interop".to_owned(),
            identifier: Some(u16::from(opener)),
            retain: false,
            payload: open,
        }));

        let accept = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

        assert_eq!(accept.publish().unwrap().topic, "bead/i/bob", "an ACCEPT");
        link.send(puback(accept.identifier(), 0));
    }
}

// spec 15.21
#[tokio::test]
async fn sends_each_connections_close_of_1001_before_its_adapters_disconnect_past_its_brokers_receive_maximum()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let options = BrokerParticipantOptions {
        heartbeat: Some(NEVER),
        ..BrokerParticipantOptions::default()
    };
    let participant = BrokerParticipant::new(Arc::new(adapter), &options).unwrap();
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop".to_owned()]))
        .unwrap();
    let starting = spawn(server.start());
    let link = script.link(PATIENCE).await.unwrap();

    link.send(connack(&Connack {
        receive_maximum: Some(1),
        ..Connack::default()
    }));
    suback_of(&link, 1).await;
    suback_of(&link, 1).await;
    starting.await.unwrap().unwrap();
    half_opened(&link, 3).await;

    let stopping = spawn(participant.stop());
    let name_let_go = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    assert_eq!(
        name_let_go.filters(),
        vec!["bead/s/interop".to_owned()],
        "its name let go"
    );
    link.send(unsuback(name_let_go.identifier(), 0));

    // * one CLOSE at a time, its PUBACK given late, each before its adapter's DISCONNECT
    let mut closes = Vec::new();

    for _ in 1..=3 {
        let close = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
        let sent = close.publish().unwrap();

        assert_eq!(sent.topic, "bead/i/bob", "to its peer");
        closes.push(parcels::read(&sent.payload));
        rest(Duration::from_millis(50)).await;
        assert!(!stopping.is_finished(), "its stop waits");
        assert_eq!(
            link.of(Kind::Publish)
                .iter()
                .filter(|packet| packet
                    .publish()
                    .is_some_and(|sent| sent.topic == "bead/i/bob"))
                .count(),
            3 + closes.len(),
            "one CLOSE alone in flight"
        );
        link.send(puback(close.identifier(), 0));
    }

    let inbox_let_go = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    assert_eq!(
        inbox_let_go.filters(),
        vec!["bead/i/ada".to_owned()],
        "its inbox let go"
    );
    link.send(unsuback(inbox_let_go.identifier(), 0));
    assert_eq!(
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0 },
        "a DISCONNECT of 0x00"
    );
    stopping.await.unwrap();

    let mut openers: Vec<_> = closes
        .into_iter()
        .map(|reading| match reading {
            ParcelReading::Parcel(parcel) => {
                assert_eq!(
                    (parcel.kind, parcel.code),
                    (7, Some(1_001)),
                    "a CLOSE of 1001"
                );
                parcel.opener
            }
            other @ (ParcelReading::NoParcel(_) | ParcelReading::DoesNotRead(..)) => {
                panic!("no CLOSE: {other:?}")
            }
        })
        .collect();

    openers.sort();
    assert_eq!(
        openers,
        ["01", "02", "03"].map(|opener| format!("00 00 00 00 00 00 00 {opener}")),
        "each connection's"
    );
}

// spec 15.26
#[tokio::test]
async fn tells_its_link_taken_over_on_a_disconnect_of_0x8e_and_lost_on_any_other_end() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let first = link_up((&adapter, &script), (&Connack::default(), None)).await;

    first.send(disconnect(0x8E));
    first.end();
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(heard.downs(), vec![down(true)], "taken over");

    // a DISCONNECT of another reason, and a cut, are a link lost
    let second = link_up((&adapter, &script), (&Connack::default(), None)).await;

    second.send(disconnect(0x95));
    second.end();
    until(|| heard.downs().len() > 1).await;

    let third = link_up((&adapter, &script), (&Connack::default(), None)).await;

    third.cut();
    until(|| heard.downs().len() > 2).await;
    assert_eq!(
        heard.downs(),
        vec![down(true), down(false), down(false)],
        "lost"
    );
}

// ── Its subscriptions ────────────────────────────────────────────────────────────────────────

// spec 15.27
#[tokio::test]
async fn subscribes_at_qos_1_no_local_0_retain_as_published_0_and_retain_handling_2_a_group_as_its_shared_subscription_held_once_its_suback_grants_qos_1_refused_on_qos_0_or_2_granted_its_filter_kept_and_on_0x80_or_more()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let subscribing = spawn(adapter.subscribe(&inbox(), BrokerSubscription::default()));
    let subscribe = link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

    assert_eq!(
        subscribe,
        Scripted::Subscribe {
            identifier: subscribe.identifier(),
            filters: vec![("bead/i/ada".to_owned(), 0b0010_0001)],
        },
        "QoS 1, No Local 0, Retain As Published 0, Retain Handling 2"
    );
    rest(Duration::from_millis(50)).await;
    assert!(!subscribing.is_finished(), "held once its SUBACK came");
    link.send(suback(subscribe.identifier(), 1));
    subscribing.await.unwrap().unwrap();

    // * a group's own filter, which its UNSUBSCRIBE names again
    let grouped = spawn(adapter.subscribe(&name(), group("interop")));
    let shared = suback_of(&link, 1).await;

    grouped.await.unwrap().unwrap();
    assert_eq!(
        shared.filters(),
        vec!["$share/interop/bead/s/interop".to_owned()],
        "its shared subscription"
    );

    let leaving = spawn(adapter.unsubscribe(&name()));
    let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    assert_eq!(
        unsubscribe.filters(),
        vec!["$share/interop/bead/s/interop".to_owned()],
        "named again"
    );
    link.send(unsuback(unsubscribe.identifier(), 0));
    leaving.await.unwrap().unwrap();

    // QoS 0 or 2 granted is refused, its filter kept, and 0x80 or more, 0x95 among it, which its
    // table does not name
    for (peer, code) in [
        ("bob", 0x00_u8),
        ("dan", 0x02),
        ("eve", 0x87),
        ("fay", 0x95),
    ] {
        let refused = format!("0x{code:02X}");
        let subscribing =
            spawn(adapter.subscribe(&topic(&["bead", "d", peer]), BrokerSubscription::default()));

        suback_of(&link, code).await;
        assert!(
            message_of(&subscribing.await.unwrap().unwrap_err()).contains(&refused),
            "{refused} refused"
        );
    }

    // * its stop lets go of what its broker holds, QoS 0 or 2 granted among it, and of nothing
    // refused by 0x80 or more
    assert_eq!(
        unsubacked_of(&link, adapter.stop()).await,
        vec![
            "bead/i/ada".to_owned(),
            "bead/d/bob".to_owned(),
            "bead/d/dan".to_owned()
        ],
        "let go"
    );
}

// spec 15.27
#[tokio::test]
async fn lets_a_subscription_go_once_its_unsuback_came_naming_the_topic_itself_where_it_held_none_and_refuses_it_on_a_code_of_0x80_or_more()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let answered = async |(peer, code): (&str, u8)| -> Result<Vec<String>, BrokerError> {
        let leaving = spawn(adapter.unsubscribe(&topic(&["bead", "d", peer])));
        let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

        link.send(unsuback(unsubscribe.identifier(), code));
        leaving.await.unwrap()?;

        Ok(unsubscribe.filters())
    };

    // * one its broker held none of is let go all the same, 0x11
    assert_eq!(
        answered(("bob", 0x11)).await.unwrap(),
        vec!["bead/d/bob".to_owned()],
        "0x11"
    );
    assert_eq!(
        answered(("bob", 0x00)).await.unwrap(),
        vec!["bead/d/bob".to_owned()],
        "0x00"
    );

    let subscribing =
        spawn(adapter.subscribe(&topic(&["bead", "d", "eve"]), BrokerSubscription::default()));

    suback_of(&link, 1).await;
    subscribing.await.unwrap().unwrap();

    // * a code of 0x80 or more, its table's or not, 0x95 among it: one under 0x80 its table does
    // not name loses its link (spec 15.29)
    for code in [0x80_u8, 0x83, 0x87, 0x8F, 0x91, 0x95] {
        let refused = format!("0x{code:02X}");

        assert!(
            message_of(&answered(("eve", code)).await.unwrap_err()).contains(&refused),
            "{refused}"
        );
    }

    // its link kept, and the filter refused its stop's to let go
    assert!(adapter.is_linked(), "kept");
    assert_eq!(
        unsubacked_of(&link, adapter.stop()).await,
        vec!["bead/d/eve".to_owned()],
        "its stop lets it go"
    );
}

// spec 15.27
#[tokio::test]
async fn fails_an_unsubscription_whose_unsuback_has_not_come_within_connect_timeout_its_link_kept_and_no_will_gone_then_reads_the_late_unsuback()
 {
    let script = script().await;
    let mut options = options_of(&script);

    options.connect_timeout = Some(Duration::from_millis(300));

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let link = link_up(
        (&adapter, &script),
        (
            &Connack::default(),
            Some(publication(topic(&["bead", "d", ID]), &[1])),
        ),
    )
    .await;
    let other = topic(&["bead", "s", "other"]);

    for each in [name(), other.clone()] {
        let subscribing = spawn(adapter.subscribe(&each, BrokerSubscription::default()));

        suback_of(&link, 1).await;
        subscribing.await.unwrap().unwrap();
    }

    // * neither UNSUBACK comes within its connect timeout: each fails, naming it, its link kept
    let started = Instant::now();
    let leaving = [
        spawn(adapter.unsubscribe(&name())),
        spawn(adapter.unsubscribe(&other)),
    ];
    let first = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    for each in leaving {
        let failed = message_of(&each.await.unwrap().unwrap_err());

        assert!(
            failed.contains("within 300 ms, its connectTimeout"),
            "naming its connect timeout: {failed}"
        );
    }

    assert!(
        started.elapsed() >= Duration::from_millis(250),
        "its connect timeout waited"
    );
    assert!(adapter.is_linked() && !link.is_closed(), "its link kept");
    assert_eq!(heard.downs(), Vec::new(), "no down");

    // * the late UNSUBACK of the first read, which lets its filter go; the second's kept for its stop
    link.send(unsuback(first.identifier(), 0));
    rest(Duration::from_millis(50)).await;
    assert!(
        adapter.is_linked() && !link.is_closed(),
        "read, its link kept"
    );
    assert_eq!(
        unsubacked_of(&link, adapter.stop()).await,
        vec!["bead/s/other".to_owned()],
        "its stop lets the second go"
    );
    assert_eq!(
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0 },
        "its DISCONNECT, no will"
    );
    assert_eq!(heard.downs(), Vec::new(), "no loss told");
}

/// What a subscription past its bound fails with: its words, `{filter}` its filter.
fn past_its_bound(filter: &str) -> String {
    format!("the subscription of {ID} to {filter} had no SUBACK within 1000 ms, its connectTimeout")
}

/// The options of an adapter of `ID` to `script` whose connect timeout is one second.
fn one_second_of(script: &MqttScript) -> MqttBrokerAdapterOptions {
    let mut options = options_of(script);

    options.connect_timeout = Some(Duration::from_secs(1));

    options
}

/// `topic` subscribed on `link`, its SUBACK withheld: its failure past its bound, naming it, its
/// link kept; the SUBSCRIBE and the UNSUBSCRIBE that went then.
async fn subscribed_past_its_bound(
    (adapter, link): (&MqttBrokerAdapter, &ScriptedLink),
    topic: &[String],
) -> (Scripted, Scripted) {
    let subscribing = spawn(adapter.subscribe(topic, BrokerSubscription::default()));
    let subscribe = link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();
    let failed = crate::testing::patience(Duration::from_secs(10), subscribing)
        .await
        .expect("failed within ten seconds")
        .unwrap()
        .unwrap_err();

    assert_eq!(
        message_of(&failed),
        past_its_bound(&topic.join("/")),
        "its words"
    );
    assert!(adapter.is_linked() && !link.is_closed(), "its link kept");

    let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    assert_eq!(
        unsubscribe.filters(),
        vec![topic.join("/")],
        "its UNSUBSCRIBE sent then"
    );

    (subscribe, unsubscribe)
}

/// What a participant's trace tells of its link and its names, and what it and its server's
/// transports report, a line each, in order.
fn told_by(participant: &BrokerParticipant) -> Arc<Mutex<Vec<String>>> {
    let told: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&told);

    participant.on_debug(Arc::new(
        move |event: &crate::debug::participant::ParticipantDebugEvent| {
            let line = match event.event {
                "link" => event.state.map(|state| format!("link {state}")),
                "names" => event.name.as_ref().map(|name| {
                    format!(
                        "{name} {}",
                        if event.is_held == Some(true) {
                            "held"
                        } else {
                            "let go"
                        }
                    )
                }),
                "report" => event
                    .report
                    .as_ref()
                    .map(|report| format!("report {report}")),
                _ => None,
            };

            if let Some(line) = line {
                hearing.lock().unwrap().push(line);
            }
        },
    ));

    told
}

// spec 15.27
#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "each case of the sentence played on a link of its own, as the other sides play it"
)]
async fn fails_a_subscription_whose_suback_has_not_come_within_connect_timeout_its_link_kept_lets_its_filter_go_by_an_unsubscribe_sent_then_and_holds_nothing_of_the_late_suback()
 {
    // * granted late: read, holding nothing; its UNSUBSCRIBE's UNSUBACK lets it go, and its stop
    // lets go of nothing more
    {
        let script = script().await;
        let adapter = adapter_of(&one_second_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up(
            (&adapter, &script),
            (
                &Connack::default(),
                Some(publication(topic(&["bead", "d", ID]), &[1])),
            ),
        )
        .await;
        let (subscribe, unsubscribe) = subscribed_past_its_bound((&adapter, &link), &name()).await;

        link.send(suback(subscribe.identifier(), 1));
        link.send(unsuback(unsubscribe.identifier(), 0));
        rest(Duration::from_millis(50)).await;

        // * the same link takes a second subscription, its script granting it
        let second = spawn(adapter.subscribe(&inbox(), BrokerSubscription::default()));

        suback_of(&link, 1).await;
        second.await.unwrap().unwrap();
        assert!(adapter.is_linked() && !link.is_closed(), "granted: linked");
        assert_eq!(heard.downs(), Vec::new(), "granted: no down");
        assert_eq!(
            unsubacked_of(&link, adapter.stop()).await,
            vec!["bead/i/ada".to_owned()],
            "granted: its stop lets the second alone go"
        );
        assert_eq!(
            link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
            Scripted::Disconnect { reason: 0 },
            "granted: its DISCONNECT, no will"
        );
        assert_eq!(heard.downs(), Vec::new(), "granted: no loss told");
        script.dispose();
    }

    // * refused late, 0x87: nothing more told
    {
        let script = script().await;
        let adapter = adapter_of(&one_second_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let departure = topic(&["bead", "d", "bob"]);
        let (subscribe, unsubscribe) =
            subscribed_past_its_bound((&adapter, &link), &departure).await;

        link.send(suback(subscribe.identifier(), 0x87));
        link.send(unsuback(unsubscribe.identifier(), 0x11));

        let second = spawn(adapter.subscribe(&inbox(), BrokerSubscription::default()));

        suback_of(&link, 1).await;
        second.await.unwrap().unwrap();
        assert!(adapter.is_linked() && !link.is_closed(), "refused: linked");
        assert_eq!(heard.downs(), Vec::new(), "refused: no down");
        assert_eq!(
            unsubacked_of(&link, adapter.stop()).await,
            vec!["bead/i/ada".to_owned()],
            "refused: its stop lets the second alone go"
        );
        script.dispose();
    }

    // * asked again before the late UNSUBACK came: held, that UNSUBACK letting go only the record
    // its own UNSUBSCRIBE named, so that its stop lets the second go
    {
        let script = script().await;
        let adapter = adapter_of(&one_second_of(&script));
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let (subscribe, unsubscribe) = subscribed_past_its_bound((&adapter, &link), &name()).await;
        let again = spawn(adapter.subscribe(&name(), BrokerSubscription::default()));
        let resubscribe = link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

        // * as its broker reads them: the late SUBACK, the UNSUBACK, then the second SUBACK
        link.send(suback(subscribe.identifier(), 1));
        link.send(unsuback(unsubscribe.identifier(), 0));
        link.send(suback(resubscribe.identifier(), 1));
        again.await.unwrap().unwrap();
        rest(Duration::from_millis(50)).await;
        assert_eq!(
            unsubacked_of(&link, adapter.stop()).await,
            vec!["bead/s/interop".to_owned()],
            "again: its stop lets the second go"
        );
        script.dispose();
    }

    // * a participant's name whose SUBACK is withheld as it links anew: reported in those words,
    // then up with its other name
    {
        let script = script().await;
        let participant = BrokerParticipant::new(
            Arc::new(adapter_of(&one_second_of(&script))),
            &BrokerParticipantOptions {
                heartbeat: Some(NEVER),
                reconnect: Some(crate::transport::TransportClientReconnectOptions {
                    delay: Some(crate::transport::TransportClientReconnectDelay::Fixed(
                        Duration::ZERO,
                    )),
                    ..crate::transport::TransportClientReconnectOptions::default()
                }),
                ..BrokerParticipantOptions::default()
            },
        )
        .unwrap();
        let server = participant
            .server(&BrokerTransportServerOptions::new(["alpha", "beta"]))
            .unwrap();
        let told = told_by(&participant);
        let starting = spawn(server.start());
        let first = script.link(PATIENCE).await.unwrap();

        first.send(connack(&Connack::default()));

        for _ in 0..3 {
            suback_of(&first, 1).await;
        }

        starting.await.unwrap().unwrap();
        first.cut();

        let second = script.link(PATIENCE).await.unwrap();

        second.send(connack(&Connack::default()));
        suback_of(&second, 1).await;

        // * alpha granted, beta's SUBACK withheld
        for _ in 0..2 {
            let subscribe = second.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

            if subscribe.filters() == ["bead/s/alpha"] {
                second.send(suback(subscribe.identifier(), 1));
            }
        }

        let started = Instant::now();

        while told.lock().unwrap().len() < 7 && started.elapsed() < Duration::from_secs(10) {
            rest(Duration::from_millis(5)).await;
        }

        assert_eq!(
            *told.lock().unwrap(),
            [
                "link up".to_owned(),
                "alpha held".to_owned(),
                "beta held".to_owned(),
                "link down".to_owned(),
                format!(
                    "report the name beta is not served: {}",
                    past_its_bound("bead/s/beta")
                ),
                "alpha held".to_owned(),
                "link up".to_owned(),
            ],
            "reported, then up without it"
        );
        assert_eq!(
            participant.names(),
            std::iter::once("alpha".to_owned()).collect(),
            "alpha alone held"
        );
        drop(spawn(async move {
            while let Ok(unsubscribe) = second.next(Some(Kind::Unsubscribe), PATIENCE).await {
                second.send(unsuback(unsubscribe.identifier(), 0));
            }
        }));
        participant.stop().await;
        script.dispose();
    }

    // * a participant's inbox whose SUBACK is withheld as it links anew: that attempt fails, its
    // adapter's stop ending that link, DISCONNECT and all, and the next attempt links
    {
        let script = script().await;
        let participant = BrokerParticipant::new(
            Arc::new(adapter_of(&one_second_of(&script))),
            &BrokerParticipantOptions {
                heartbeat: Some(NEVER),
                reconnect: Some(crate::transport::TransportClientReconnectOptions {
                    delay: Some(crate::transport::TransportClientReconnectDelay::Fixed(
                        Duration::ZERO,
                    )),
                    ..crate::transport::TransportClientReconnectOptions::default()
                }),
                ..BrokerParticipantOptions::default()
            },
        )
        .unwrap();
        let told = told_by(&participant);
        let starting = spawn(participant.start());
        let first = script.link(PATIENCE).await.unwrap();

        first.send(connack(&Connack::default()));
        suback_of(&first, 1).await;
        starting.await.unwrap().unwrap();
        first.cut();

        let withheld = script.link(PATIENCE).await.unwrap();

        withheld.send(connack(&Connack::default()));
        withheld
            .next(Some(Kind::Subscribe), PATIENCE)
            .await
            .unwrap();

        // * its UNSUBSCRIBEs answered, so that its stop's DISCONNECT goes at once
        for _ in 0..2 {
            let unsubscribe = withheld
                .next(Some(Kind::Unsubscribe), Duration::from_secs(10))
                .await
                .unwrap();

            withheld.send(unsuback(unsubscribe.identifier(), 0));
        }

        assert_eq!(
            withheld
                .next(Some(Kind::Disconnect), Duration::from_secs(10))
                .await
                .unwrap(),
            Scripted::Disconnect { reason: 0 },
            "its adapter's stop ended that link"
        );

        let third = script.link(Duration::from_secs(10)).await.unwrap();

        third.send(connack(&Connack::default()));
        suback_of(&third, 1).await;
        until(|| told.lock().unwrap().len() == 3).await;
        assert_eq!(
            *told.lock().unwrap(),
            ["link up", "link down", "link up"],
            "up again, nothing reported"
        );
        drop(spawn(async move {
            while let Ok(unsubscribe) = third.next(Some(Kind::Unsubscribe), PATIENCE).await {
                third.send(unsuback(unsubscribe.identifier(), 0));
            }
        }));
        participant.stop().await;
        script.dispose();
    }
}

// spec 15.27
#[tokio::test]
async fn keeps_the_packet_identifier_of_a_request_its_broker_has_not_answered_out_of_every_later_request_on_its_link_and_fails_a_request_that_finds_none_free()
 {
    // * a SUBSCRIBE and its UNSUBSCRIBE never answered, then 65,535 QoS 1 PUBLISHes, each
    // acknowledged at once: none takes their identifiers
    {
        let script = script().await;
        let adapter = adapter_of(&one_second_of(&script));
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let (subscribe, unsubscribe) = subscribed_past_its_bound((&adapter, &link), &name()).await;
        let taken = [subscribe.identifier(), unsubscribe.identifier()];
        let mut sent = 0_usize;
        let mut reused = Vec::new();

        while sent < 65_535 {
            let batch = (65_535 - sent).min(1_000);
            let publishing: Vec<_> = (0..batch)
                .map(|_| adapter.publish(publication(inbox(), &[1])))
                .collect();

            for _ in 0..batch {
                let publish = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
                let identifier = publish.identifier();

                if taken.contains(&identifier) {
                    reused.push(identifier);
                }

                link.send(puback(identifier, 0));
            }

            for published in publishing {
                published.await.unwrap();
            }

            sent += batch;
        }

        assert_eq!(reused, Vec::<u16>::new(), "no identifier taken again");
        assert!(adapter.is_linked(), "linked");
        link.cut();
        adapter.stop().await;
        script.dispose();
    }

    // * a SUBSCRIBE and 65,534 QoS 1 PUBLISHes awaiting their answer: a further subscription
    // finds no identifier free and fails at once
    {
        let script = script().await;
        let mut options = options_of(&script);

        options.connect_timeout = Some(Duration::from_secs(60));

        let adapter = adapter_of(&options);
        let link = link_up(
            (&adapter, &script),
            (
                &Connack {
                    receive_maximum: Some(65_535),
                    ..Connack::default()
                },
                None,
            ),
        )
        .await;
        let subscribing = adapter.subscribe(&name(), BrokerSubscription::default());
        let publishing: Vec<_> = (0..65_534)
            .map(|_| adapter.publish(publication(inbox(), &[1])))
            .collect();
        let further = crate::testing::patience(
            Duration::from_secs(10),
            adapter.subscribe(
                &topic(&["bead", "s", "other"]),
                BrokerSubscription::default(),
            ),
        )
        .await
        .expect("failed within ten seconds");

        assert_eq!(
            further.map_err(|error| message_of(&error)),
            Err("every Packet Identifier of its link awaits an answer".to_owned()),
            "none free"
        );
        assert!(adapter.is_linked() && !link.is_closed(), "its link kept");
        drop((subscribing, publishing));

        // * cut, so that its stop drains nothing its broker would never answer
        link.cut();
        adapter.stop().await;
        script.dispose();
    }
}

// spec 15.25
#[tokio::test]
async fn refuses_a_group_once_its_connack_says_shared_subscription_available_0_or_its_suback_0x9e()
{
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up(
        (&adapter, &script),
        (
            &Connack {
                shared_subscription_available: Some(false),
                ..Connack::default()
            },
            None,
        ),
    )
    .await;
    let refused = adapter
        .subscribe(&name(), group("interop"))
        .await
        .unwrap_err();

    assert!(
        message_of(&refused).contains("no shared subscription"),
        "{refused}"
    );
    rest(Duration::from_millis(50)).await;
    assert!(link.of(Kind::Subscribe).is_empty(), "no SUBSCRIBE sent");
    adapter.stop().await;

    // its SUBACK's 0x9E refuses that group, and every one after it on that link
    let again = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let first = spawn(adapter.subscribe(&name(), group("interop")));

    suback_of(&again, 0x9E).await;
    assert!(
        message_of(&first.await.unwrap().unwrap_err()).contains("0x9E"),
        "0x9E"
    );
    assert!(
        message_of(
            &adapter
                .subscribe(&name(), group("interop"))
                .await
                .unwrap_err()
        )
        .contains("no shared subscription"),
        "none after it"
    );
    adapter.stop().await;

    // and an adapter told its broker offers none states it, and refuses one as asked
    let mut options = options_of(&script);

    options.groups = Some(false);

    let none = adapter_of(&options);

    assert!(
        !none.capabilities().contains(BrokerCapabilities::GROUPS),
        "none"
    );
    assert!(
        adapter.capabilities().contains(BrokerCapabilities::GROUPS),
        "groups"
    );
    assert!(
        matches!(
            none.subscribe(&name(), group("interop")).await,
            Err(BrokerError::Refused(_))
        ),
        "refused as asked"
    );
}

// ── Its publications ─────────────────────────────────────────────────────────────────────────

// spec 15.28
#[tokio::test]
async fn publishes_at_qos_1_and_retain_0_a_life_in_whole_seconds_rounded_up_where_one_is_asked_and_no_other_property()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    for (life, seconds) in [
        (None, None),
        (Some(1), Some(1)),
        (Some(1_000), Some(1)),
        (Some(1_001), Some(2)),
        (Some(60_000), Some(60)),
    ] {
        let mut asked = publication(inbox(), &[1, 2, 3]);

        asked.expires_after = life.map(Duration::from_millis);

        let publishing = spawn(adapter.publish(asked));
        let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

        link.send(puback(sent.identifier(), 0));
        assert_eq!(
            publishing.await.unwrap().unwrap(),
            BrokerPublished::Taken,
            "taken"
        );

        let sent = sent.publish().unwrap();

        assert_eq!(sent.payload, vec![1, 2, 3], "its payload");
        assert_eq!(sent.qos, 1, "QoS 1");
        assert!(!sent.retain, "RETAIN 0");
        assert_eq!(sent.topic, "bead/i/ada", "its topic");
        assert_eq!(sent.message_expiry_interval, seconds, "{life:?}: its life");
        assert_eq!(
            sent.properties,
            if seconds.is_some() {
                vec![0x02]
            } else {
                vec![]
            },
            "no other property"
        );
    }

    adapter.stop().await;

    // at most once, each of QoS 0, which no PUBACK answers
    let mut options = options_of(&script);

    options.delivery = Some(BrokerDelivery::AtMostOnce);

    let quick = adapter_of(&options);
    let quick_link = link_up((&quick, &script), (&Connack::default(), None)).await;

    assert_eq!(quick.delivery(), BrokerDelivery::AtMostOnce, "at most once");

    // its bound counts no Packet Identifier, which a QoS 0 PUBLISH has none of
    let shape = MqttPublishShapeOptions {
        is_at_most_once: Some(true),
        ..MqttPublishShapeOptions::default()
    };

    assert_eq!(
        Some(quick.maximum_payload_bytes(&inbox())),
        largest_payload("bead/i/ada", u64::from(LARGEST_PACKET_SIZE), &shape),
        "no Packet Identifier counted"
    );
    assert!(
        !quick
            .capabilities()
            .contains(BrokerCapabilities::NO_SUBSCRIBER),
        "no word of a subscriber"
    );
    assert_eq!(
        quick
            .publish(publication(inbox(), &[1, 2, 3]))
            .await
            .unwrap(),
        BrokerPublished::Taken,
        "taken as it went"
    );
    assert_eq!(
        quick_link
            .next(Some(Kind::Publish), PATIENCE)
            .await
            .unwrap()
            .publish()
            .unwrap()
            .qos,
        0,
        "QoS 0"
    );
    quick.stop().await;
}

/// A broker that answers a CONNACK, then reads nothing until it is told to read again, from when
/// it reads on to its end: its URL, what tells it, and the bytes it read once told.
struct Stalled {
    url: String,
    resume: Option<tokio::sync::oneshot::Sender<()>>,
    peer: JoinHandle<usize>,
}

impl Stalled {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("mqtt://{}", listener.local_addr().unwrap());
        let (resume, resumed) = tokio::sync::oneshot::channel::<()>();
        let peer = spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = vec![0_u8; 65_536];

            // its CONNECT, one small write
            assert!(socket.read(&mut buffer).await.unwrap() > 0, "its CONNECT");
            socket
                .write_all(&connack(&Connack::default()))
                .await
                .unwrap();

            // ! it reads nothing more until told, and drops its socket where it never is
            if resumed.await.is_err() {
                return 0;
            }

            let mut read = 0_usize;

            while let Ok(count) = socket.read(&mut buffer).await
                && count > 0
            {
                read = read.saturating_add(count);
            }

            read
        });

        Self {
            url,
            resume: Some(resume),
            peer,
        }
    }

    fn options(&self) -> MqttBrokerAdapterOptions {
        let mut options = MqttBrokerAdapterOptions::new(&self.url, ID);

        options.password = Some(PASSWORD.to_owned());
        options.delivery = Some(BrokerDelivery::AtMostOnce);

        options
    }

    fn resume(&mut self) {
        if let Some(resume) = self.resume.take() {
            resume.send(()).ok();
        }
    }
}

/// `count` publications at most once of a MiB each to `adapter`'s inbox, each under way.
fn mebibytes_of(
    (adapter, count): (&MqttBrokerAdapter, usize),
) -> Vec<JoinHandle<Result<BrokerPublished, BrokerError>>> {
    let payload = Bytes::from(vec![0_u8; 1_048_576]);

    (0..count)
        .map(|_| spawn(adapter.publish(BrokerPublication::new(inbox(), payload.clone()))))
        .collect()
}

// spec 15.23, 15.28
#[tokio::test]
async fn takes_a_publication_at_most_once_once_its_packet_is_written_holding_it_while_its_broker_reads_nothing()
 {
    let mut stalled = Stalled::new().await;
    let adapter = adapter_of(&stalled.options());

    adapter.start(BrokerStart::default()).await.unwrap();

    // * far past what its socket holds unread
    let publishing = mebibytes_of((&adapter, 64));

    rest(Duration::from_millis(300)).await;

    let settled = publishing
        .iter()
        .filter(|publishing| publishing.is_finished())
        .count();

    assert!(
        settled < 64,
        "{settled} of 64 settled while nothing is read"
    );
    assert!(
        !publishing.last().unwrap().is_finished(),
        "the last one held"
    );
    assert!(adapter.is_linked(), "its link up");

    // * each taken once its broker reads it
    stalled.resume();

    for publishing in publishing {
        assert_eq!(
            crate::testing::patience(PATIENCE, publishing)
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            BrokerPublished::Taken,
            "taken once written"
        );
    }

    adapter.stop().await;
    assert!(
        crate::testing::patience(PATIENCE, stalled.peer)
            .await
            .unwrap()
            .unwrap()
            >= 64 * 1_048_576,
        "every one read"
    );
}

// spec 15.26, 15.28
#[tokio::test]
async fn loses_its_link_where_its_broker_reads_nothing_under_a_steady_flow_at_most_once_its_keep_alive_counted_from_what_was_written()
 {
    let stalled = Stalled::new().await;
    let mut options = stalled.options();

    options.keep_alive = Some(Duration::from_secs(1));

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);

    adapter.start(BrokerStart::default()).await.unwrap();

    let mut publishing = mebibytes_of((&adapter, 64));
    let started = Instant::now();

    // * a publication each 200 ms, none of which is written: none keeps its link alive
    while heard.downs().is_empty() && started.elapsed() < PATIENCE {
        publishing.push(spawn(adapter.publish(publication(inbox(), &[1]))));
        rest(Duration::from_millis(200)).await;
    }

    assert_eq!(heard.downs(), vec![down(false)], "its link lost");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "within a Keep Alive and a half of its last write"
    );

    let mut failed = 0;

    for publishing in publishing {
        match crate::testing::patience(PATIENCE, publishing)
            .await
            .unwrap()
            .unwrap()
        {
            Ok(published) => assert_eq!(published, BrokerPublished::Taken, "taken"),
            Err(error) => {
                assert!(
                    message_of(&error).contains("no PINGRESP within half its Keep Alive"),
                    "{error}"
                );
                failed += 1;
            }
        }
    }

    assert!(failed > 0, "what was not written failed with its link");
    adapter.stop().await;
    drop(stalled);
}

// spec 15.26, 15.28
#[tokio::test]
async fn retires_its_link_where_a_publication_at_most_once_is_given_up_before_its_packet_is_written()
 {
    let mut stalled = Stalled::new().await;
    let adapter = adapter_of(&stalled.options());
    let heard = heard_of(&adapter);

    adapter.start(BrokerStart::default()).await.unwrap();

    let held = mebibytes_of((&adapter, 64));
    let signal = CancellationToken::new();
    let mut asked = publication(inbox(), &[1]);

    asked.signal = Some(signal.clone());

    let given_up = spawn(adapter.publish(asked));

    rest(Duration::from_millis(100)).await;
    assert!(!given_up.is_finished(), "held behind what is not written");
    signal.cancel();
    assert!(
        message_of(&given_up.await.unwrap().unwrap_err()).contains("was cancelled"),
        "given up"
    );
    // * it may go yet, so its link goes
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(heard.downs(), vec![down(false)], "its link retired");

    for publishing in held {
        let outcome = crate::testing::patience(PATIENCE, publishing)
            .await
            .unwrap()
            .unwrap();

        if let Err(error) = outcome {
            assert!(message_of(&error).contains("was retired"), "{error}");
        }
    }

    // * its connection closed, so that what waited, it among it, never goes
    stalled.resume();
    assert!(
        crate::testing::patience(PATIENCE, stalled.peer)
            .await
            .unwrap()
            .unwrap()
            < 64 * 1_048_576,
        "what waited never written"
    );
    adapter.stop().await;
}

/// A gate on the loopback between an adapter and its script: what the script writes goes through
/// always, what the adapter writes until the gate is shut, from when nothing of it is read, as a
/// broker that stops reading, until it opens again.
struct Gate {
    url: String,
    open: tokio::sync::watch::Sender<bool>,
    piping: JoinHandle<()>,
}

impl Gate {
    async fn to(script: &MqttScript) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("mqtt://{}", listener.local_addr().unwrap());
        let target = script.url().trim_start_matches("mqtt://").to_owned();
        let (open, mut opened) = tokio::sync::watch::channel(true);
        let piping = spawn(async move {
            let (adapter, _) = listener.accept().await.unwrap();
            let broker = tokio::net::TcpStream::connect(&target).await.unwrap();
            let (mut from_adapter, mut to_adapter) = adapter.into_split();
            let (mut from_broker, mut to_broker) = broker.into_split();
            let answering = spawn(async move {
                tokio::io::copy(&mut from_broker, &mut to_adapter)
                    .await
                    .ok();
            });
            let mut buffer = vec![0_u8; 65_536];

            loop {
                // ! shut, nothing of the adapter's is read: what it writes stays in its socket
                if opened.wait_for(|is_open| *is_open).await.is_err() {
                    break;
                }

                tokio::select! {
                    biased;
                    changed = opened.changed() => {
                        if changed.is_err() {
                            break;
                        }
                    }
                    read = from_adapter.read(&mut buffer) => {
                        let Ok(count @ 1..) = read else {
                            break;
                        };

                        if to_broker.write_all(&buffer[..count]).await.is_err() {
                            break;
                        }
                    }
                }
            }

            to_broker.shutdown().await.ok();
            answering.await.ok();
        });

        Self { url, open, piping }
    }

    fn shut(&self) {
        self.open.send_replace(false);
    }

    fn reopen(&self) {
        self.open.send_replace(true);
    }
}

impl Drop for Gate {
    fn drop(&mut self) {
        self.piping.abort();
    }
}

#[derive(Default)]
struct ClientErrors(Mutex<Vec<String>>);

impl ClientListener for ClientErrors {
    fn on_error(&self, error: &RouterError) {
        self.0.lock().unwrap().push(error.to_string());
    }
}

fn parcel_of(payload: &[u8]) -> Parcel {
    let ParcelRead::Parcel(parcel) = read_parcel(&Bytes::copy_from_slice(payload)) else {
        panic!("a parcel that reads");
    };

    parcel
}

/// The OPEN `link` reads, `gate` shut behind it, then answered by an ACCEPT of bob's whose bound is
/// 65,536.
async fn accepted_behind(gate: &Gate, link: &ScriptedLink) {
    let open = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
    let open = open.publish().unwrap();

    assert_eq!(open.topic, "bead/s/interop", "its OPEN");

    let accept = Parcel {
        flags: Some(0),
        opener: parcel_of(&open.payload).opener,
        acceptor: 0xB0B,
        sequence: 1,
        id: Some("bob".to_owned()),
        incarnation: Some(0xB0B),
        bound: Some(65_536),
        ..Parcel::of(kinds::ACCEPT)
    };

    // * its broker reads nothing more of it from here on
    gate.shut();
    link.send(publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        identifier: None,
        retain: false,
        payload: write_parcel(&accept).unwrap().to_vec(),
    }));
}

/// The parcels `link` reads to bob's inbox up to a CLOSE, each SUBSCRIBE and UNSUBSCRIBE meanwhile
/// granted.
async fn parcels_to_bob(link: &ScriptedLink) -> Vec<Parcel> {
    let mut parcels = Vec::new();

    loop {
        let packet = link.next(None, PATIENCE).await.unwrap();

        if packet.kind() == Kind::Subscribe {
            link.send(suback(packet.identifier(), 1));
        } else if packet.kind() == Kind::Unsubscribe {
            link.send(unsuback(packet.identifier(), 0));
        } else if let Some(published) = packet.publish() {
            assert_eq!(published.topic, "bead/i/bob", "to its peer");

            let parcel = parcel_of(&published.payload);
            let is_close = parcel.kind == kinds::CLOSE;

            parcels.push(parcel);

            if is_close {
                return parcels;
            }
        }
    }
}

// spec 15.23
#[tokio::test]
async fn holds_what_waits_for_its_broker_to_maximum_unsent_bytes_over_a_link_at_most_once_whose_broker_reads_nothing_and_loses_the_connection_with_a_close_of_4000_past_it()
 {
    const BOUND: u64 = 1_048_576;
    const CAP: u64 = 64 * 1_048_576;
    const ENVELOPE: usize = 60_000;

    let script = script().await;
    let gate = Gate::to(&script).await;
    let mut options = MqttBrokerAdapterOptions::new(&gate.url, ID);

    options.password = Some(PASSWORD.to_owned());
    options.delivery = Some(BrokerDelivery::AtMostOnce);

    let adapter = Arc::new(adapter_of(&options));
    let heard = heard_of(&adapter);
    let participant = BrokerParticipant::new(
        Arc::<MqttBrokerAdapter>::clone(&adapter),
        &BrokerParticipantOptions {
            heartbeat: Some(NEVER),
            ..BrokerParticipantOptions::default()
        },
    )
    .unwrap();
    let client = participant
        .client(&BrokerTransportClientOptions {
            maximum_unsent_bytes: Some(BOUND),
        })
        .unwrap();
    let errors = Arc::new(ClientErrors::default());

    client.listen(Arc::<ClientErrors>::clone(&errors));

    let connecting = spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));
    let link = script.link(PATIENCE).await.unwrap();

    link.send(connack(&Connack::default()));
    suback_of(&link, 1).await;

    accepted_behind(&gate, &link).await;
    connecting.await.unwrap().unwrap();

    // * an envelope a DATA each, each sent in a turn of its own so that its adapter's writer
    // writes what its socket takes: what is written is taken, what is not waits, counted
    let envelope = TransportMessage {
        data: Bytes::from(vec![0_u8; ENVELOPE]),
        ..TransportMessage::default()
    };
    let mut sent = 0_u64;
    let mut largest = 0_u64;

    while errors.0.lock().unwrap().is_empty()
        && sent * u64::try_from(ENVELOPE).unwrap() < CAP
        && client.send(envelope.clone()).is_ok()
    {
        sent += 1;
        rest(Duration::from_millis(1)).await;

        let unsent = participant.gauges().counts["largestUnsentBytes"];

        assert!(unsent <= BOUND, "{unsent} bytes wait, past {BOUND}");
        largest = largest.max(unsent);
    }

    until(|| !errors.0.lock().unwrap().is_empty()).await;
    assert_eq!(
        *errors.0.lock().unwrap(),
        [
            "the connection to bob is closed with 4000: what waits for its broker would pass maximumUnsentBytes, 1048576 bytes"
        ],
        "refused past its bound after {sent} envelopes"
    );
    assert!(
        largest + u64::try_from(ENVELOPE).unwrap() > BOUND,
        "{largest} bytes waited at most"
    );
    assert_eq!(
        client.ready_state(),
        ReadyState::Closed,
        "its connection lost"
    );
    assert!(adapter.is_linked(), "its link up");

    // * its broker reads again: each DATA that went, in its order, then the CLOSE of 4000 the next
    gate.reopen();

    let parcels = parcels_to_bob(&link).await;
    let data: Vec<u64> = parcels
        .iter()
        .filter(|parcel| parcel.kind == kinds::DATA)
        .map(|parcel| parcel.sequence)
        .collect();
    let went = u64::try_from(data.len()).unwrap();
    let close = parcels.last().unwrap();

    assert_eq!(data, (3..went + 3).collect::<Vec<_>>(), "in its order");
    assert_eq!(
        (close.kind, close.sequence, close.code),
        (kinds::CLOSE, went + 3, Some(4_000)),
        "its CLOSE, the next"
    );
    assert!(
        went < sent,
        "{went} of {sent} envelopes went, the last lost"
    );
    assert_eq!(heard.downs(), Vec::new(), "no down");
    unsubacked_of(&link, participant.stop()).await;
}

// spec 15.28
#[tokio::test]
async fn holds_its_qos_1_publications_to_its_connacks_receive_maximum_the_next_one_going_once_a_puback_came_and_delays_no_other_packet_for_them()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up(
        (&adapter, &script),
        (
            &Connack {
                receive_maximum: Some(2),
                ..Connack::default()
            },
            None,
        ),
    )
    .await;
    let publishing: Vec<_> = (1..=5_u8)
        .map(|index| spawn(adapter.publish(publication(inbox(), &[index]))))
        .collect();

    rest(Duration::from_millis(100)).await;
    assert_eq!(sent_of(&link).len(), 2, "two in flight");

    // * a SUBSCRIBE goes past them, its quota none of theirs
    let subscribing =
        spawn(adapter.subscribe(&topic(&["bead", "d", "bob"]), BrokerSubscription::default()));

    suback_of(&link, 1).await;
    subscribing.await.unwrap().unwrap();
    assert_eq!(sent_of(&link).len(), 2, "still two");

    for expected in 3..=5_usize {
        let oldest = sent_of(&link)[expected.saturating_sub(3)].identifier();

        link.send(puback(oldest, 0));
        until(|| sent_of(&link).len() == expected).await;
        assert_eq!(sent_of(&link).len(), expected, "one more");
    }

    for sent in sent_of(&link).iter().skip(3) {
        link.send(puback(sent.identifier(), 0));
    }

    for each in publishing {
        assert_eq!(
            each.await.unwrap().unwrap(),
            BrokerPublished::Taken,
            "taken"
        );
    }

    assert_eq!(
        payloads_of(&sent_of(&link)),
        vec![1, 2, 3, 4, 5],
        "in their order"
    );
    assert_eq!(
        unsubacked_of(&link, adapter.stop()).await,
        vec!["bead/d/bob".to_owned()],
        "let go"
    );
}

// spec 15.24, 15.28
#[tokio::test]
async fn sends_what_waits_on_its_brokers_receive_maximum_before_its_stops_disconnect_within_its_connect_timeout_and_fails_what_has_not_gone_by_then()
 {
    let script = script().await;
    let mut options = options_of(&script);

    options.connect_timeout = Some(Duration::from_secs(1));

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let one = Connack {
        receive_maximum: Some(1),
        ..Connack::default()
    };
    let link = link_up((&adapter, &script), (&one, None)).await;
    let publishing: Vec<_> = (1..=3_u8)
        .map(|index| spawn(adapter.publish(publication(inbox(), &[index]))))
        .collect();

    until(|| sent_of(&link).len() == 1).await;

    // * its stop takes no publication, and sends what waits first, one PUBACK at a time
    let stopping = spawn(adapter.stop());
    let refused = adapter
        .publish(publication(inbox(), &[4]))
        .await
        .unwrap_err();

    assert_eq!(
        message_of(&refused),
        "the link of ada is not up",
        "none taken once it stops"
    );

    for index in 0..3 {
        until(|| sent_of(&link).len() == index + 1).await;
        assert_eq!(sent_of(&link).len(), index + 1, "one at a time");
        link.send(puback(sent_of(&link)[index].identifier(), 0));
    }

    stopping.await.unwrap();

    for each in publishing {
        assert_eq!(
            each.await.unwrap().unwrap(),
            BrokerPublished::Taken,
            "each taken"
        );
    }

    assert_eq!(
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0 },
        "no will"
    );
    assert_eq!(
        link.packets()
            .iter()
            .filter(|packet| matches!(packet.kind(), Kind::Publish | Kind::Disconnect))
            .map(Scripted::kind)
            .collect::<Vec<_>>(),
        vec![
            Kind::Publish,
            Kind::Publish,
            Kind::Publish,
            Kind::Disconnect
        ],
        "each sent before its DISCONNECT"
    );
    assert_eq!(
        payloads_of(&sent_of(&link)),
        vec![1, 2, 3],
        "in their order"
    );

    // * its broker answers none: past its connect timeout, what has not gone fails, and its
    // DISCONNECT goes
    let silent = link_up((&adapter, &script), (&one, None)).await;
    let unanswered: Vec<_> = [5_u8, 6]
        .into_iter()
        .map(|index| spawn(adapter.publish(publication(inbox(), &[index]))))
        .collect();

    silent.next(Some(Kind::Publish), PATIENCE).await.unwrap();

    let started = Instant::now();

    adapter.stop().await;
    assert!(
        started.elapsed() >= Duration::from_millis(900),
        "its connect timeout waited"
    );

    for each in unanswered {
        assert_eq!(
            message_of(&each.await.unwrap().unwrap_err()),
            "the link of ada stopped",
            "each failed"
        );
    }

    assert_eq!(
        silent.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0 },
        "its DISCONNECT, no will"
    );
    assert_eq!(sent_of(&silent).len(), 1, "the second never sent");
    assert_eq!(heard.downs(), Vec::new(), "no loss told");
}

// spec 15.24, 15.26
#[tokio::test]
async fn lets_go_at_its_stop_of_each_subscription_its_link_holds_once_what_it_was_handed_went_one_unsubscribe_per_filter_sent_at_once_and_their_unsubacks_of_0x00_or_0x11_awaited_together_then_sends_its_disconnect_of_0x00()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    // * its inbox, a name of its group and a peer's departure
    for (each, grouped) in [
        (inbox(), None),
        (name(), Some("interop")),
        (topic(&["bead", "d", "bob"]), None),
    ] {
        let subscription = grouped.map_or_else(BrokerSubscription::default, group);
        let subscribing = spawn(adapter.subscribe(&each, subscription));

        suback_of(&link, 1).await;
        subscribing.await.unwrap().unwrap();
    }

    let publishing = spawn(adapter.publish(publication(topic(&["bead", "i", "bob"]), &[1])));
    let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
    let stopping = spawn(adapter.stop());

    rest(Duration::from_millis(100)).await;
    assert!(
        link.of(Kind::Unsubscribe).is_empty(),
        "none while what it was handed awaits its PUBACK"
    );
    link.send(puback(sent.identifier(), 0));
    assert_eq!(
        publishing.await.unwrap().unwrap(),
        BrokerPublished::Taken,
        "taken"
    );

    // * each read before any UNSUBACK is sent: all of them at once
    let mut unsubscribes = Vec::new();

    for _ in 0..3 {
        unsubscribes.push(link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap());
    }

    assert_eq!(
        unsubscribes
            .iter()
            .map(Scripted::filters)
            .collect::<Vec<_>>(),
        vec![
            vec!["bead/i/ada".to_owned()],
            vec!["$share/interop/bead/s/interop".to_owned()],
            vec!["bead/d/bob".to_owned()],
        ],
        "one filter each"
    );

    // * 0x11, none held, lets one go as 0x00 does
    for (index, unsubscribe) in unsubscribes.iter().enumerate() {
        rest(Duration::from_millis(50)).await;
        assert!(
            link.of(Kind::Disconnect).is_empty(),
            "its DISCONNECT once every UNSUBACK came"
        );
        link.send(unsuback(
            unsubscribe.identifier(),
            if index == 1 { 0x11 } else { 0x00 },
        ));
    }

    stopping.await.unwrap();
    assert_eq!(
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0 },
        "its DISCONNECT"
    );
    assert_eq!(
        kinds_of(&link),
        vec![
            Kind::Connect,
            Kind::Subscribe,
            Kind::Subscribe,
            Kind::Subscribe,
            Kind::Publish,
            Kind::Unsubscribe,
            Kind::Unsubscribe,
            Kind::Unsubscribe,
            Kind::Disconnect,
        ],
        "its packets"
    );
    assert_eq!(heard.downs(), Vec::new(), "no loss told");
}

// spec 15.26, 15.30
#[tokio::test]
async fn sends_its_stops_disconnect_of_0x00_all_the_same_where_an_unsuback_refuses_or_none_comes_what_it_was_handed_and_its_unsubacks_awaited_within_one_connect_timeout_of_its_call()
 {
    let script = script().await;
    let clock = SteppingClock::new(std::time::UNIX_EPOCH);
    let mut options = options_of(&script);

    options.connect_timeout = Some(Duration::from_secs(1));
    options.clock = Some(Arc::<SteppingClock>::clone(&clock));

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    for each in [inbox(), topic(&["bead", "d", "bob"])] {
        let subscribing = spawn(adapter.subscribe(&each, BrokerSubscription::default()));

        suback_of(&link, 1).await;
        subscribing.await.unwrap().unwrap();
    }

    let publishing = spawn(adapter.publish(publication(topic(&["bead", "i", "bob"]), &[1])));
    let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
    let started = clock.monotonic();
    let stopping = spawn(adapter.stop());

    // * most of its connect timeout spent on what it was handed
    until(|| clock.dues().contains(&Duration::from_secs(1))).await;
    assert!(
        clock.dues().contains(&Duration::from_secs(1)),
        "its stop armed"
    );
    clock.advance(Duration::from_millis(700)).await;
    assert!(!stopping.is_finished(), "still draining");
    link.send(puback(sent.identifier(), 0));
    assert_eq!(
        publishing.await.unwrap().unwrap(),
        BrokerPublished::Taken,
        "taken"
    );

    let refused = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();
    // the second's UNSUBACK withheld
    link.send(unsuback(refused.identifier(), 0x80));
    clock.advance(Duration::from_millis(299)).await;
    assert!(!stopping.is_finished(), "its connect timeout waited");
    clock.advance(Duration::from_millis(1)).await;
    stopping.await.unwrap();

    assert_eq!(
        clock.monotonic().saturating_sub(started),
        Duration::from_secs(1),
        "one connect timeout from its call"
    );
    assert_eq!(
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0 },
        "its DISCONNECT, no will"
    );
    assert_eq!(heard.downs(), Vec::new(), "no loss told");
}

// spec 15.26, 15.27
#[tokio::test]
async fn lets_each_filter_go_at_its_stop_in_an_unsubscribe_of_its_own_none_past_its_connacks_maximum_packet_size()
 {
    let maximum_packet_size = 64;
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up(
        (&adapter, &script),
        (
            &Connack {
                maximum_packet_size: Some(maximum_packet_size),
                ..Connack::default()
            },
            None,
        ),
    )
    .await;
    let padding = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
    let departures: Vec<Vec<String>> = ["amy", "bea", "cyd", "dot", "eve"]
        .iter()
        .map(|peer| topic(&["bead", "d", &format!("{peer}-{padding}")]))
        .collect();

    for each in &departures {
        let subscribing = spawn(adapter.subscribe(each, BrokerSubscription::default()));

        suback_of(&link, 1).await;
        subscribing.await.unwrap().unwrap();
    }

    let filters = unsubacked_of(&link, adapter.stop()).await;
    let unsubscribes = link.of(Kind::Unsubscribe);

    assert_eq!(
        filters,
        departures
            .iter()
            .map(|each| each.join("/"))
            .collect::<Vec<_>>(),
        "each let go"
    );
    assert_eq!(
        unsubscribes
            .iter()
            .map(|each| each.filters().len())
            .collect::<Vec<_>>(),
        vec![1, 1, 1, 1, 1],
        "one filter each"
    );

    for unsubscribe in &unsubscribes {
        assert!(
            unsubscribe_bytes(unsubscribe.identifier(), &unsubscribe.filters())
                <= usize::try_from(maximum_packet_size).unwrap(),
            "within its bound"
        );
    }

    // * one packet of them all would pass it, which its broker ends the link for, its will sent
    assert!(
        unsubscribe_bytes(1, &filters) > usize::try_from(maximum_packet_size).unwrap(),
        "one of them all past it"
    );
}

// spec 15.27
#[tokio::test]
async fn lets_go_at_its_stop_of_a_filter_whose_subscribe_went_with_no_suback_yet_its_subscription_failed()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let subscribing = spawn(adapter.subscribe(&name(), group("interop")));
    let subscribe = link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();
    let stopping = spawn(adapter.stop());
    let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    assert_eq!(
        unsubscribe.filters(),
        vec!["$share/interop/bead/s/interop".to_owned()],
        "let go"
    );
    // * its SUBACK, come behind, holds nothing: its broker read the UNSUBSCRIBE after it
    link.send(suback(subscribe.identifier(), 1));
    link.send(unsuback(unsubscribe.identifier(), 0));
    stopping.await.unwrap();
    assert_eq!(
        message_of(&subscribing.await.unwrap().unwrap_err()),
        "the link of ada stopped",
        "failed"
    );
    assert_eq!(
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0 },
        "its DISCONNECT"
    );
}

// spec 15.21, 15.27
#[tokio::test]
async fn sends_an_unsubscribe_asked_while_its_filter_s_suback_has_not_come_at_once_before_what_is_asked_after_it_and_lets_the_filter_go_on_its_unsuback()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let subscribing = spawn(adapter.subscribe(&name(), group("interop")));
    let subscribe = link.next(None, PATIENCE).await.unwrap();

    // * its UNSUBSCRIBE goes at once, never behind that SUBACK, and what is asked after it behind it
    let leaving = spawn(adapter.unsubscribe(&name()));
    let publishing = spawn(adapter.publish(publication(topic(&["bead", "i", "bob"]), &[1])));
    let unsubscribe = link.next(None, PATIENCE).await.unwrap();
    let published = link.next(None, PATIENCE).await.unwrap();

    assert_eq!(
        [subscribe.kind(), unsubscribe.kind(), published.kind()],
        [Kind::Subscribe, Kind::Unsubscribe, Kind::Publish],
        "its SUBSCRIBE, its UNSUBSCRIBE, then its PUBLISH, before any answer"
    );
    assert_eq!(
        unsubscribe.filters(),
        vec!["$share/interop/bead/s/interop".to_owned()],
        "the filter its SUBSCRIBE named"
    );
    assert!(
        !subscribing.is_finished() && !leaving.is_finished(),
        "neither answered yet"
    );

    // * its SUBACK resolves the subscription, its UNSUBACK the unsubscription
    link.send(suback(subscribe.identifier(), 1));
    subscribing.await.unwrap().unwrap();
    link.send(unsuback(unsubscribe.identifier(), 0));
    leaving.await.unwrap().unwrap();
    link.send(puback(published.identifier(), 0));
    publishing.await.unwrap().unwrap();

    // * let go: its stop has no filter of it left to let go
    assert_eq!(
        unsubacked_of(&link, adapter.stop()).await,
        Vec::<String>::new(),
        "the filter let go on its UNSUBACK"
    );
}

// spec 15.27
#[tokio::test]
async fn keeps_a_subscription_asked_again_while_its_unsubscribe_awaits_its_unsuback_which_its_stop_then_lets_go()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let subscribing = spawn(adapter.subscribe(&name(), group("interop")));

    suback_of(&link, 1).await;
    subscribing.await.unwrap().unwrap();

    // * let go, then asked again before that UNSUBACK came
    let leaving = spawn(adapter.unsubscribe(&name()));
    let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();
    let again = spawn(adapter.subscribe(&name(), group("interop")));
    let subscribe = link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

    link.send(unsuback(unsubscribe.identifier(), 0));
    link.send(suback(subscribe.identifier(), 1));
    leaving.await.unwrap().unwrap();
    again.await.unwrap().unwrap();
    assert_eq!(
        unsubacked_of(&link, adapter.stop()).await,
        vec!["$share/interop/bead/s/interop".to_owned()],
        "the second let go"
    );
}

// spec 15.26, 15.28
#[tokio::test]
async fn sends_no_unsubscribe_at_its_stop_ahead_of_a_publication_that_waits_on_its_brokers_receive_maximum()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up(
        (&adapter, &script),
        (
            &Connack {
                receive_maximum: Some(2),
                ..Connack::default()
            },
            None,
        ),
    )
    .await;
    let subscribing = spawn(adapter.subscribe(&inbox(), BrokerSubscription::default()));

    suback_of(&link, 1).await;
    subscribing.await.unwrap().unwrap();

    // * a peer's CLOSE each, as a participant's stop hands them on
    let publishing: Vec<_> = (1..=4_u8)
        .map(|index| spawn(adapter.publish(publication(topic(&["bead", "i", "bob"]), &[index]))))
        .collect();

    until(|| sent_of(&link).len() == 2).await;

    let stopping = spawn(adapter.stop());

    for index in 0..4 {
        until(|| sent_of(&link).len() == (index + 2).min(4)).await;
        rest(Duration::from_millis(20)).await;
        assert!(
            link.of(Kind::Unsubscribe).is_empty(),
            "none while one waits"
        );
        link.send(puback(sent_of(&link)[index].identifier(), 0));
    }

    assert_eq!(
        unsubacked_of(&link, Box::pin(async move { stopping.await.unwrap() })).await,
        vec!["bead/i/ada".to_owned()],
        "its inbox let go"
    );

    for each in publishing {
        assert_eq!(
            each.await.unwrap().unwrap(),
            BrokerPublished::Taken,
            "taken"
        );
    }

    link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap();
    assert_eq!(
        kinds_of(&link),
        vec![
            Kind::Connect,
            Kind::Subscribe,
            Kind::Publish,
            Kind::Publish,
            Kind::Publish,
            Kind::Publish,
            Kind::Unsubscribe,
            Kind::Disconnect,
        ],
        "its packets"
    );
}

// spec 15.28
#[tokio::test]
async fn reads_a_puback_of_0x00_or_of_none_as_taken_0x10_as_no_subscriber_and_0x80_or_more_as_refused()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    // its PUBACK of a code, or of none, its Remaining Length 2
    let answered = async |code: Option<u8>| -> Result<BrokerPublished, BrokerError> {
        let publishing = spawn(adapter.publish(publication(name(), &[1])));
        let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
        let [high, low] = sent.identifier().to_be_bytes();

        link.send(code.map_or_else(
            || vec![0x40, 0x02, high, low],
            |code| puback(sent.identifier(), code),
        ));

        publishing.await.unwrap()
    };

    assert_eq!(
        answered(None).await.unwrap(),
        BrokerPublished::Taken,
        "none"
    );
    assert_eq!(
        answered(Some(0x00)).await.unwrap(),
        BrokerPublished::Taken,
        "0x00"
    );
    assert_eq!(
        answered(Some(0x10)).await.unwrap(),
        BrokerPublished::NoSubscriber,
        "0x10"
    );

    // * each of 0x80 or more its table names, and 0x95, which it does not
    for code in [0x80_u8, 0x83, 0x87, 0x90, 0x91, 0x97, 0x99, 0x95] {
        let refused = format!("0x{code:02X}");

        assert!(
            message_of(&answered(Some(code)).await.unwrap_err()).contains(&refused),
            "{refused}"
        );
    }

    assert!(adapter.is_linked(), "its link kept");
    assert_eq!(heard.downs(), Vec::new(), "no down");
    assert!(
        adapter
            .capabilities()
            .contains(BrokerCapabilities::NO_SUBSCRIBER),
        "it offers no subscriber"
    );
    adapter.stop().await;
}

// spec 15.27, 15.28
#[tokio::test]
async fn reads_an_acknowledgement_of_0x80_or_more_its_table_does_not_name_as_a_refusal_awaited_or_not_naming_its_code_its_link_kept()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    // * a PUBACK of 0x95 as Mosquitto 2.1.4 sends it past its `message_size_limit`
    let publishing = spawn(adapter.publish(publication(name(), &[1])));
    let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

    link.send(puback_bytes(0x40, (sent.identifier(), 0x95)));
    assert!(
        message_of(&publishing.await.unwrap().unwrap_err()).contains("0x95"),
        "a PUBACK of 0x95 refused"
    );

    let next = spawn(adapter.publish(publication(name(), &[2])));
    let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

    link.send(puback(sent.identifier(), 0));
    assert_eq!(
        next.await.unwrap().unwrap(),
        BrokerPublished::Taken,
        "the next taken"
    );

    // a SUBACK of 0x95: refused, its filter forgotten, since 0x80 or more installs none
    let refused =
        spawn(adapter.subscribe(&topic(&["bead", "d", "eve"]), BrokerSubscription::default()));

    suback_of(&link, 0x95).await;
    assert!(
        message_of(&refused.await.unwrap().unwrap_err()).contains("0x95"),
        "a SUBACK of 0x95 refused"
    );

    // an UNSUBACK of 0x95: refused, its filter kept for its stop
    let subscribing =
        spawn(adapter.subscribe(&topic(&["bead", "d", "bob"]), BrokerSubscription::default()));

    suback_of(&link, 1).await;
    subscribing.await.unwrap().unwrap();

    let leaving = spawn(adapter.unsubscribe(&topic(&["bead", "d", "bob"])));
    let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    link.send(unsuback(unsubscribe.identifier(), 0x95));
    assert!(
        message_of(&leaving.await.unwrap().unwrap_err()).contains("0x95"),
        "an UNSUBACK of 0x95 refused"
    );

    // * an UNSUBACK of 0xFF no request awaits, ignored
    link.send(unsuback(0x7777, 0xFF));
    rest(Duration::from_millis(50)).await;
    assert!(adapter.is_linked() && !link.is_closed(), "its link kept");
    assert_eq!(heard.downs(), Vec::new(), "no down");
    assert!(!link.kinds().contains(&Kind::Disconnect), "no DISCONNECT");
    assert_eq!(
        unsubacked_of(&link, adapter.stop()).await,
        vec!["bead/d/bob".to_owned()],
        "its stop lets go of the filter its UNSUBACK refused, and of none its SUBACK refused"
    );
    script.dispose();
}

// spec 15.28
#[tokio::test]
async fn refuses_a_publication_past_its_connacks_maximum_packet_size_before_it_goes() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up(
        (&adapter, &script),
        (
            &Connack {
                maximum_packet_size: Some(1_024),
                ..Connack::default()
            },
            None,
        ),
    )
    .await;
    let room = adapter.maximum_payload_bytes(&inbox());

    // its bound counts a life, whatever the publication
    assert_eq!(
        Some(room),
        largest_payload("bead/i/ada", 1_024, &MqttPublishShapeOptions::default()),
        "a life counted"
    );

    let mut fits = BrokerPublication::new(
        inbox(),
        Bytes::from(vec![0; usize::try_from(room).unwrap()]),
    );

    fits.expires_after = Some(Duration::from_secs(1));

    let fitting = spawn(adapter.publish(fits));
    let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

    link.send(puback(sent.identifier(), 0));
    assert_eq!(
        fitting.await.unwrap().unwrap(),
        BrokerPublished::Taken,
        "taken"
    );

    let mut past = BrokerPublication::new(
        inbox(),
        Bytes::from(vec![0; usize::try_from(room).unwrap().saturating_add(1)]),
    );

    past.expires_after = Some(Duration::from_secs(1));

    let refused = adapter.publish(past).await.unwrap_err();

    assert!(
        message_of(&refused).contains("past its broker's Maximum Packet Size, 1024 bytes"),
        "{refused}"
    );
    rest(Duration::from_millis(50)).await;
    assert_eq!(sent_of(&link).len(), 1, "never sent");
    adapter.stop().await;
}

// spec 15.28
#[tokio::test]
async fn reports_no_payload_room_where_its_connacks_maximum_packet_size_cannot_hold_a_publish_to_the_topic_and_refuses_even_an_empty_publication()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up(
        (&adapter, &script),
        (
            &Connack {
                maximum_packet_size: Some(16),
                ..Connack::default()
            },
            None,
        ),
    )
    .await;

    assert_eq!(adapter.maximum_payload_bytes(&inbox()), 0, "no room");

    let refused = adapter
        .publish(BrokerPublication::new(inbox(), Bytes::new()))
        .await
        .unwrap_err();

    assert!(
        message_of(&refused).contains("past its broker's Maximum Packet Size, 16 bytes"),
        "{refused}"
    );
    assert!(adapter.is_linked(), "its link kept");
    rest(Duration::from_millis(50)).await;
    assert!(sent_of(&link).is_empty(), "never sent");
    adapter.stop().await;
}

#[tokio::test]
async fn writes_1_byte_for_a_connacks_maximum_packet_size_of_1() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let _link = link_up(
        (&adapter, &script),
        (
            &Connack {
                maximum_packet_size: Some(1),
                ..Connack::default()
            },
            None,
        ),
    )
    .await;
    let refused = adapter
        .publish(BrokerPublication::new(inbox(), Bytes::new()))
        .await
        .unwrap_err();

    assert!(
        message_of(&refused).ends_with(", past its broker's Maximum Packet Size, 1 byte"),
        "{refused}"
    );
    adapter.stop().await;
}

// spec 15.30
#[tokio::test]
async fn tells_its_link_up_once_its_connack_came_and_bounds_what_it_publishes_by_that_connacks_maximum_packet_size_the_last_links_while_it_is_down()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let read = || (adapter.is_linked(), adapter.maximum_payload_bytes(&inbox()));
    let bound_of = |size: u32| {
        largest_payload(
            "bead/i/ada",
            u64::from(size),
            &MqttPublishShapeOptions::default(),
        )
        .unwrap()
    };

    // * before any link, what MQTT 5 writes at most
    assert_eq!(
        read(),
        (false, bound_of(LARGEST_PACKET_SIZE)),
        "before any link"
    );

    let first = link_up(
        (&adapter, &script),
        (
            &Connack {
                maximum_packet_size: Some(1_024),
                ..Connack::default()
            },
            None,
        ),
    )
    .await;

    assert_eq!(read(), (true, bound_of(1_024)), "its CONNACK's");
    first.cut();
    until(|| !adapter.is_linked()).await;

    // the last link's while it is down, and while the next one starts
    assert_eq!(read(), (false, bound_of(1_024)), "the last link's");

    let starting = adapter.start(BrokerStart::default());
    let second = script.link(PATIENCE).await.unwrap();

    assert_eq!(read(), (false, bound_of(1_024)), "as it starts");
    second.send(connack(&Connack::default()));
    starting.await.unwrap();
    assert_eq!(
        read(),
        (true, bound_of(LARGEST_PACKET_SIZE)),
        "its next CONNACK's"
    );
    adapter.stop().await;
    assert_eq!(
        read(),
        (false, bound_of(LARGEST_PACKET_SIZE)),
        "once stopped"
    );
}

// ── What it is handed ────────────────────────────────────────────────────────────────────────

// spec 15.29, MQTT 5.0 §4.6
#[tokio::test]
async fn acknowledges_its_messages_in_the_order_they_came_whatever_order_they_are_settled_in() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    link.send([9, 10, 11].map(message_to_its_inbox).concat());
    until(|| heard.messages().len() == 3).await;

    let messages = heard.messages();

    messages[2].settle();
    messages[1].settle();
    messages[0].settle();
    until(|| link.of(Kind::Puback).len() == 3).await;
    assert_eq!(
        link.of(Kind::Puback)
            .iter()
            .map(Scripted::identifier)
            .collect::<Vec<_>>(),
        [9, 10, 11],
        "in the order they came"
    );
    assert_eq!(adapter.unsettled(), 0, "each acknowledged");
    adapter.stop().await;
}

// spec 15.29
#[tokio::test]
async fn hands_each_message_on_before_its_puback_which_goes_once_it_is_settled_and_once() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    link.send(publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        identifier: Some(7),
        payload: vec![9],
        ..Publish::default()
    }));
    until(|| !heard.messages().is_empty()).await;

    let messages = heard.messages();

    assert_eq!(messages.len(), 1, "one");
    assert_eq!(messages[0].payload().as_ref(), [9], "its payload");
    assert_eq!(messages[0].topic(), inbox().as_slice(), "its topic");
    assert_eq!(adapter.unsettled(), 1, "unsettled");
    rest(Duration::from_millis(50)).await;
    assert!(link.of(Kind::Puback).is_empty(), "no PUBACK yet");

    messages[0].settle();
    messages[0].settle();

    assert_eq!(
        link.next(Some(Kind::Puback), PATIENCE).await.unwrap(),
        Scripted::Puback {
            identifier: 7,
            reason: 0,
        },
        "its PUBACK of 0x00"
    );
    // read once the broker holds the PUBACK, which its owner writes after it lowered the count
    assert_eq!(adapter.unsettled(), 0, "settled");
    rest(Duration::from_millis(50)).await;
    assert_eq!(link.of(Kind::Puback).len(), 1, "once");
    assert_eq!(heard.messages().len(), 1, "handed on once");

    // * one of QoS 0, which no PUBACK answers, handed on with nothing to acknowledge
    link.send(publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        payload: vec![8],
        ..Publish::default()
    }));
    until(|| heard.messages().len() > 1).await;
    heard.messages()[1].settle();
    assert_eq!(heard.messages()[1].payload().as_ref(), [8], "its payload");
    assert_eq!(adapter.unsettled(), 0, "nothing to acknowledge");
    adapter.stop().await;
}

// spec 15.29, decision 0044: a settle offers its PUBACK to its owner, which writes every write of
// a link; the count falls in that owner's turn, so a read in the settle's own turn still counts it,
// where the other sides read 0 (a platform row of the support matrix)
#[tokio::test]
async fn reads_one_unsettled_in_its_settle_s_own_turn_and_none_once_its_owner_wrote_the_puback() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    link.send(publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        identifier: Some(5),
        payload: vec![1],
        ..Publish::default()
    }));
    until(|| !heard.messages().is_empty()).await;
    heard.messages()[0].settle();

    assert_eq!(
        adapter.unsettled(),
        1,
        "counted still, in the settle's own turn"
    );
    assert_eq!(
        link.next(Some(Kind::Puback), PATIENCE).await.unwrap(),
        Scripted::Puback {
            identifier: 5,
            reason: 0,
        },
        "its PUBACK, its owner's turn run"
    );
    assert_eq!(
        adapter.unsettled(),
        0,
        "none, once the broker holds its PUBACK"
    );
    adapter.stop().await;
}

// spec 15.29
#[tokio::test]
async fn drops_a_message_whose_retain_is_1_acknowledging_it() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let unsettled = adapter.clone();
    let options = BrokerParticipantOptions {
        heartbeat: Some(NEVER),
        ..BrokerParticipantOptions::default()
    };

    let participant = BrokerParticipant::new(Arc::new(adapter), &options).unwrap();
    let errors = Arc::new(Mutex::new(Vec::new()));
    let told = Arc::clone(&errors);

    participant.on_error(Arc::new(move |error| {
        told.lock().unwrap().push(error.to_string());
    }));

    let starting = spawn(participant.start());
    let link = script.link(PATIENCE).await.unwrap();

    link.send(connack(&Connack::default()));
    suback_of(&link, 1).await;
    starting.await.unwrap().unwrap();
    link.send(publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        identifier: Some(3),
        retain: true,
        payload: vec![0xFF],
    }));
    assert_eq!(
        link.next(Some(Kind::Puback), PATIENCE).await.unwrap(),
        Scripted::Puback {
            identifier: 3,
            reason: 0,
        },
        "acknowledged"
    );
    assert_eq!(unsettled.unsettled(), 0, "settled");
    assert_eq!(*errors.lock().unwrap(), Vec::<String>::new(), "no error");
    assert_eq!(
        unsubacked_of(&link, participant.stop()).await,
        vec!["bead/i/ada".to_owned()],
        "let go"
    );
}

#[tokio::test]
async fn writes_1_byte_for_its_own_maximum_packet_size_of_1() {
    let script = script().await;
    let mut options = options_of(&script);

    options.maximum_packet_size = Some(1);

    let adapter = adapter_of(&options);
    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();

    // a CONNACK of 5 bytes, past it
    link.send(vec![0x20, 0x03, 0x00, 0x00, 0x00]);

    let failed = starting.await.unwrap_err();

    assert!(
        message_of(&failed).ends_with(", past its Maximum Packet Size, 1 byte"),
        "{failed}"
    );
    assert!(link.closed(PATIENCE).await, "closed before its CONNACK");
}

// spec 15.29
#[tokio::test]
async fn closes_its_link_no_disconnect_on_a_packet_past_its_own_maximum_packet_size_read_at_its_length()
 {
    let script = script().await;
    let mut options = options_of(&script);

    options.maximum_packet_size = Some(1_100);

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);

    // a PUBLISH of 1,118 bytes in all, after its CONNACK
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    link.send(publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        identifier: Some(1),
        payload: vec![0; 1_100],
        ..Publish::default()
    }));
    assert!(link.closed(PATIENCE).await, "closed");
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(heard.downs(), vec![down(false)], "lost");

    // a fixed header alone, announcing 16,777,221 bytes, after the CONNACK of a second link
    let second = link_up((&adapter, &script), (&Connack::default(), None)).await;

    second.send(vec![0x32, 0x80, 0x80, 0x80, 0x08]);
    assert!(second.closed(PATIENCE).await, "closed at its length");
    until(|| heard.downs().len() > 1).await;
    assert_eq!(heard.downs(), vec![down(false), down(false)], "lost too");

    // a CONNACK's fixed header alone, announcing 16,777,221 bytes: its start fails
    let starting = adapter.start(BrokerStart::default());
    let third = script.link(PATIENCE).await.unwrap();

    third.send(vec![0x20, 0x80, 0x80, 0x80, 0x08]);

    let failed = starting.await.unwrap_err();

    assert!(
        message_of(&failed).contains("past its Maximum Packet Size"),
        "{failed}"
    );
    assert!(third.closed(PATIENCE).await, "closed before its CONNACK");
    assert_eq!(
        heard.downs(),
        vec![down(false), down(false)],
        "no down for a start"
    );
    assert!(heard.messages().is_empty(), "nothing handed on");

    for each in [&link, &second, &third] {
        assert!(
            each.of(Kind::Disconnect).is_empty() && each.of(Kind::Puback).is_empty(),
            "no DISCONNECT, no PUBACK"
        );
    }
}

// spec 15.29
#[tokio::test]
async fn loses_its_link_once_on_a_packet_past_its_maximum_packet_size_beside_its_connack_in_one_read()
 {
    let script = script().await;
    let mut options = options_of(&script);

    options.maximum_packet_size = Some(1_100);

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();
    let mut bytes = connack(&Connack::default());

    bytes.extend_from_slice(&[0x32, 0x80, 0x80, 0x80, 0x08]);
    link.send(bytes);
    assert!(
        link.closed(PATIENCE).await,
        "closed at its length, no body sent"
    );
    let outcome = crate::testing::patience(PATIENCE, starting).await.unwrap();

    assert!(
        outcome.is_ok(),
        "its CONNACK accepts its start: {outcome:?}"
    );
    assert_eq!(heard.downs(), vec![down(false)], "lost once");
    assert!(heard.messages().is_empty(), "nothing handed on");
    assert!(!adapter.is_linked(), "down");
    assert_eq!(
        link.kinds(),
        vec![Kind::Connect],
        "no DISCONNECT, no PUBACK"
    );
    adapter.stop().await;
    script.dispose();
}

// spec 15.29
#[tokio::test]
async fn loses_its_link_once_on_a_packet_past_its_maximum_packet_size_after_its_connack_before_its_caller_resumes()
 {
    let script = script().await;
    let mut options = options_of(&script);

    options.maximum_packet_size = Some(1_100);

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();

    // * the owner accepts its CONNACK and marks its link up in one turn; the caller leaves its
    // start future unpolled until the later header loses the link
    link.send(connack(&Connack {
        maximum_packet_size: Some(1_024),
        ..Connack::default()
    }));
    until(|| adapter.is_linked()).await;
    assert!(
        adapter.is_linked(),
        "its CONNACK is accepted before the header"
    );
    link.send(vec![0x32, 0x80, 0x80, 0x80, 0x08]);
    assert!(
        link.closed(PATIENCE).await,
        "closed at its length, no body sent"
    );
    let outcome = crate::testing::patience(PATIENCE, starting).await.unwrap();

    assert!(
        outcome.is_ok(),
        "its accepted start keeps its outcome: {outcome:?}"
    );
    assert_eq!(heard.downs(), vec![down(false)], "lost once");
    assert!(heard.messages().is_empty(), "nothing handed on");
    assert!(!adapter.is_linked(), "down");
    assert_eq!(
        adapter.maximum_payload_bytes(&inbox()),
        largest_payload("bead/i/ada", 1_024, &MqttPublishShapeOptions::default()).unwrap(),
        "its CONNACK's bound, the last link's"
    );
    assert_eq!(
        link.kinds(),
        vec![Kind::Connect],
        "no DISCONNECT, no PUBACK"
    );
    adapter.stop().await;
    script.dispose();
}

// spec 15.29
#[tokio::test]
async fn loses_its_link_no_disconnect_on_a_packet_its_client_cannot_read() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    // * a PUBLISH to its inbox carrying a property MQTT 5 does not define, 0x7F, and a Remaining
    // Length still continuing at its fourth byte (MQTT 5.0 §2.2.2.2, §1.5.5)
    let unreadable = unreadable_publish();

    for (index, packet) in [unreadable.clone(), vec![0x30, 0xFF, 0xFF, 0xFF, 0xFF, 0x01]]
        .into_iter()
        .enumerate()
    {
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

        link.send(packet);
        assert!(link.closed(PATIENCE).await, "its network connection closed");
        until(|| heard.downs().len() > index).await;
        assert_eq!(heard.downs(), vec![down(false); index + 1], "lost once");
        assert!(!adapter.is_linked(), "down");
        assert_eq!(link.kinds(), vec![Kind::Connect], "no DISCONNECT");
    }

    // and beside its CONNACK in one read: its start succeeds, and its link is lost once
    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();
    let mut bytes = connack(&Connack::default());

    bytes.extend_from_slice(&unreadable);
    link.send(bytes);
    assert!(link.closed(PATIENCE).await, "its network connection closed");
    let outcome = crate::testing::patience(PATIENCE, starting).await.unwrap();

    assert!(
        outcome.is_ok(),
        "its CONNACK accepts its start: {outcome:?}"
    );
    until(|| heard.downs().len() > 2).await;
    assert_eq!(heard.downs(), vec![down(false); 3], "lost once");
    assert!(!adapter.is_linked(), "down");
    assert_eq!(link.kinds(), vec![Kind::Connect], "no DISCONNECT");

    // * a success code with an undefined property in the UNSUBACK cannot let the subscription go
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let leaving = adapter.unsubscribe(&name());
    let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();
    let [high, low] = unsubscribe.identifier().to_be_bytes();

    link.send(vec![0xB0, 0x06, high, low, 0x02, 0x7F, 0x00, 0x00]);
    let failure = crate::testing::patience(PATIENCE, leaving)
        .await
        .unwrap()
        .expect_err("never let go");

    assert!(
        message_of(&failure).contains(LOST),
        "failed with its loss: {failure:?}"
    );
    assert!(link.closed(PATIENCE).await, "its network connection closed");
    until(|| heard.downs().len() > 3).await;
    assert_eq!(heard.downs(), vec![down(false); 4], "lost once");
    assert!(!adapter.is_linked(), "down");
    assert_eq!(
        link.kinds(),
        vec![Kind::Connect, Kind::Unsubscribe],
        "no DISCONNECT"
    );
    assert!(heard.messages().is_empty(), "nothing handed on");
    adapter.stop().await;
    script.dispose();
}

/// What a case asks before its broker's answer comes: a subscription, a letting go, a publication,
/// or nothing, its answer then to an identifier its link never used.
#[derive(Clone, Copy, Debug)]
enum Asked {
    Subscription,
    Unsubscription,
    Publication,
    Nothing,
}

/// A SUBACK's or an UNSUBACK's bytes, `first` its type and flags, to `identifier`: no property,
/// then `codes`, whatever their count.
fn acknowledgement_bytes(first: u8, (identifier, codes): (u16, &[u8])) -> Vec<u8> {
    let mut bytes = vec![first, u8::try_from(codes.len()).unwrap().saturating_add(3)];

    bytes.extend_from_slice(&identifier.to_be_bytes());
    bytes.push(0);
    bytes.extend_from_slice(codes);

    bytes
}

/// A PUBACK's bytes, `first` its type and flags, to `identifier`: its code and no properties'
/// length, as Mosquitto writes one.
fn puback_bytes(first: u8, (identifier, code): (u16, u8)) -> Vec<u8> {
    let [high, low] = identifier.to_be_bytes();

    vec![first, 0x03, high, low, code]
}

/// A PUBLISH to its inbox carrying a property MQTT 5 does not define, 0x7F (MQTT 5.0 §2.2.2.2).
fn unreadable_publish() -> Vec<u8> {
    let mut unreadable = vec![0x30, 0x0F, 0x00, 0x0A];

    unreadable.extend_from_slice(b"bead/i/ada");
    unreadable.extend_from_slice(&[0x02, 0x7F, 0x00]);

    unreadable
}

/// A PUBLISH of `QoS` 0 to its inbox, of one byte.
fn inbox_publish(payload: u8) -> Vec<u8> {
    publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        payload: vec![payload],
        ..Publish::default()
    })
}

/// `asked` asked of `adapter` and its packet read off `link`: its outcome as it comes, and the
/// identifier an answer names, one its link never used where nothing was asked.
async fn asked_of(
    (adapter, link): (&MqttBrokerAdapter, &ScriptedLink),
    asked: Asked,
) -> (Option<JoinHandle<Result<String, BrokerError>>>, u16) {
    let peer = topic(&["bead", "d", "bob"]);
    let (asking, kind) = match asked {
        Asked::Subscription => {
            let subscribing = adapter.subscribe(&peer, BrokerSubscription::default());

            (
                spawn(async move { subscribing.await.map(|()| "held".to_owned()) }),
                Kind::Subscribe,
            )
        }
        Asked::Unsubscription => {
            let leaving = adapter.unsubscribe(&peer);

            (
                spawn(async move { leaving.await.map(|()| "let go".to_owned()) }),
                Kind::Unsubscribe,
            )
        }
        Asked::Publication => {
            let publishing = adapter.publish(publication(name(), &[1]));

            (
                spawn(async move { publishing.await.map(|published| format!("{published:?}")) }),
                Kind::Publish,
            )
        }
        Asked::Nothing => return (None, 0x7777),
    };
    let packet = link.next(Some(kind), PATIENCE).await.unwrap();

    (Some(asking), packet.identifier())
}

const LOST: &str = "the link of ada went down: its broker sent";

// spec 15.26, 15.27, 15.28, 15.29
#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "each case of the sentence played on a link of its own, as the other sides play it"
)]
async fn loses_its_link_no_disconnect_on_an_acknowledgement_of_a_reason_code_under_0x80_its_table_does_not_name_or_of_a_count_of_codes_other_than_one_awaited_or_not_its_start_failed_before_its_connack()
 {
    type Answer = fn(u16) -> Vec<u8>;

    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    // * what it is, what was asked, its broker's answer, and the packet its loss names, none where
    // a check of its client's other than its table's finds it first (spec 15.29)
    let cases: [(&str, Asked, Answer, Option<&str>); 13] = [
        (
            "an UNSUBACK of 0x01",
            Asked::Unsubscription,
            |identifier| unsuback(identifier, 0x01),
            Some("an UNSUBACK of 0x01"),
        ),
        (
            "a SUBACK of 0x03",
            Asked::Subscription,
            |identifier| suback(identifier, 0x03),
            Some("a SUBACK of 0x03"),
        ),
        (
            "a PUBACK of 0x01",
            Asked::Publication,
            |identifier| puback_bytes(0x40, (identifier, 0x01)),
            Some("a PUBACK of 0x01"),
        ),
        (
            "a SUBACK of 0x01 0x01",
            Asked::Subscription,
            |identifier| acknowledgement_bytes(0x90, (identifier, &[0x01, 0x01])),
            Some("a SUBACK of 2 Reason Codes"),
        ),
        (
            "a SUBACK of 0x01 0x87",
            Asked::Subscription,
            |identifier| acknowledgement_bytes(0x90, (identifier, &[0x01, 0x87])),
            Some("a SUBACK of 2 Reason Codes"),
        ),
        (
            "an UNSUBACK of 0x00 0x11",
            Asked::Unsubscription,
            |identifier| acknowledgement_bytes(0xB0, (identifier, &[0x00, 0x11])),
            Some("an UNSUBACK of 2 Reason Codes"),
        ),
        (
            "a SUBACK of no code",
            Asked::Subscription,
            |identifier| acknowledgement_bytes(0x90, (identifier, &[])),
            None,
        ),
        (
            "an UNSUBACK of no code",
            Asked::Unsubscription,
            |identifier| acknowledgement_bytes(0xB0, (identifier, &[])),
            None,
        ),
        (
            "a SUBACK of 0x03 carrying property 0x7F",
            Asked::Subscription,
            |identifier| {
                let [high, low] = identifier.to_be_bytes();

                vec![0x90, 0x06, high, low, 0x02, 0x7F, 0x00, 0x03]
            },
            None,
        ),
        // no request awaiting it
        (
            "an UNSUBACK of 0x01 no request awaits",
            Asked::Nothing,
            |identifier| unsuback(identifier, 0x01),
            Some("an UNSUBACK of 0x01"),
        ),
        (
            "a PUBACK of 0x01 no request awaits",
            Asked::Nothing,
            |identifier| puback_bytes(0x40, (identifier, 0x01)),
            Some("a PUBACK of 0x01"),
        ),
        (
            "a SUBACK of 0x01 0x01 no request awaits",
            Asked::Nothing,
            |identifier| acknowledgement_bytes(0x90, (identifier, &[0x01, 0x01])),
            Some("a SUBACK of 2 Reason Codes"),
        ),
        (
            "an UNSUBACK of no code no request awaits",
            Asked::Nothing,
            |identifier| acknowledgement_bytes(0xB0, (identifier, &[])),
            None,
        ),
    ];

    for (index, (said, asked, answer, named)) in cases.into_iter().enumerate() {
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let (asking, identifier) = asked_of((&adapter, &link), asked).await;
        let mut bytes = answer(identifier);

        // * a PUBLISH to its inbox behind it, in the same write
        bytes.extend(inbox_publish(9));
        link.send(bytes);
        assert!(
            link.closed(PATIENCE).await,
            "{said}: its network connection closed"
        );

        if let Some(asking) = asking {
            let outcome = crate::testing::patience(PATIENCE, asking)
                .await
                .unwrap()
                .unwrap();
            let lost = message_of(&outcome.expect_err("never held, let go nor taken"));

            assert!(lost.contains(LOST), "{said}: failed with its loss: {lost}");
            assert!(
                named.is_none_or(|named| lost.contains(named)),
                "{said}: its loss names it: {lost}"
            );
            assert!(!lost.contains("refused"), "{said}: never refused: {lost}");
        }

        until(|| heard.downs().len() > index).await;
        assert_eq!(
            heard.downs(),
            vec![down(false); index + 1],
            "{said}: lost once"
        );
        assert!(!adapter.is_linked(), "{said}: down");
        assert!(
            !link.kinds().contains(&Kind::Disconnect),
            "{said}: no DISCONNECT"
        );
    }

    // * before its CONNACK, in the same write: another packet first, its code unread, no down
    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();
    let mut bytes = unsuback(0x7777, 0x01);

    bytes.extend(connack(&Connack::default()));
    link.send(bytes);
    assert!(link.closed(PATIENCE).await, "its network connection closed");

    let failed = crate::testing::patience(PATIENCE, starting)
        .await
        .unwrap()
        .unwrap_err();

    assert_eq!(
        message_of(&failed),
        "the link of ada ended before its CONNACK: its broker sent another packet first",
        "its start failed"
    );
    rest(Duration::from_millis(50)).await;
    assert_eq!(heard.downs().len(), cases.len(), "no down");
    assert!(!adapter.is_linked(), "down");
    assert_eq!(link.kinds(), vec![Kind::Connect], "no DISCONNECT");
    assert!(heard.messages().is_empty(), "nothing behind it handed on");
    adapter.stop().await;
    script.dispose();
}

/// Where a stop meets a packet its client cannot read: in its let-go or its drain, or with a
/// SUBSCRIBE under way.
#[derive(Clone, Copy, Debug)]
enum AtStop {
    LettingGoPublish,
    LettingGoUnsuback,
    LettingGoNoCode,
    DrainingPuback,
    SubscribingSuback,
}

impl AtStop {
    fn unreadable(self, identifier: u16, unsubscribe: u16) -> Vec<u8> {
        match self {
            Self::LettingGoPublish => unreadable_publish(),
            Self::LettingGoUnsuback => unsuback(unsubscribe, 0x01),
            Self::LettingGoNoCode => acknowledgement_bytes(0xB0, (unsubscribe, &[])),
            Self::DrainingPuback => puback_bytes(0x40, (identifier, 0x01)),
            Self::SubscribingSuback => acknowledgement_bytes(0x90, (identifier, &[0x01, 0x01])),
        }
    }
}

// spec 15.26, 15.29
#[tokio::test]
async fn ends_its_stop_at_once_without_disconnect_on_an_unreadable_packet_and_tells_its_loss_while_an_acknowledgement_is_pending()
 {
    let script = script().await;
    let mut options = options_of(&script);

    options.connect_timeout = Some(Duration::from_secs(5));

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);

    for case in [
        AtStop::LettingGoPublish,
        AtStop::LettingGoUnsuback,
        AtStop::LettingGoNoCode,
        AtStop::DrainingPuback,
        AtStop::SubscribingSuback,
    ] {
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let is_letting_go = matches!(
            case,
            AtStop::LettingGoPublish | AtStop::LettingGoUnsuback | AtStop::LettingGoNoCode
        );

        if is_letting_go {
            for peer in ["bob", "eve"] {
                let subscribing = spawn(
                    adapter.subscribe(&topic(&["bead", "d", peer]), BrokerSubscription::default()),
                );

                suback_of(&link, 1).await;
                subscribing.await.unwrap().unwrap();
            }
        }

        let publishing = matches!(case, AtStop::DrainingPuback)
            .then(|| spawn(adapter.publish(publication(name(), &[1]))));
        let subscribing = matches!(case, AtStop::SubscribingSuback).then(|| {
            spawn(adapter.subscribe(&topic(&["bead", "d", "bob"]), BrokerSubscription::default()))
        });
        let identifier = match case {
            AtStop::DrainingPuback => link
                .next(Some(Kind::Publish), PATIENCE)
                .await
                .unwrap()
                .identifier(),
            AtStop::SubscribingSuback => link
                .next(Some(Kind::Subscribe), PATIENCE)
                .await
                .unwrap()
                .identifier(),
            AtStop::LettingGoPublish | AtStop::LettingGoUnsuback | AtStop::LettingGoNoCode => 0,
        };
        let before = heard.downs().len();
        let started = Instant::now();
        let stopping = spawn(adapter.stop());
        let unsubscribe = if is_letting_go || subscribing.is_some() {
            let first = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();
            if is_letting_go {
                link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();
            }

            first.identifier()
        } else {
            0
        };
        link.send(case.unreadable(identifier, unsubscribe));
        crate::testing::patience(PATIENCE, stopping)
            .await
            .unwrap()
            .unwrap();

        let waited = started.elapsed();

        assert!(
            waited < Duration::from_millis(2_500),
            "{case:?}: settled at once, within half its connect timeout: {waited:?}"
        );
        assert!(
            link.closed(PATIENCE).await,
            "{case:?}: its network connection closed"
        );
        assert!(
            !link.kinds().contains(&Kind::Disconnect),
            "{case:?}: no DISCONNECT"
        );

        if let Some(publishing) = publishing {
            let lost = message_of(&publishing.await.unwrap().unwrap_err());

            assert!(
                lost.contains(LOST) && lost.contains("a PUBACK of 0x01"),
                "{case:?}: its publication failed with its loss, never taken: {lost}"
            );
        }

        if let Some(subscribing) = subscribing {
            let lost = message_of(&subscribing.await.unwrap().unwrap_err());

            assert!(lost.contains(LOST), "{case:?}: {lost}");
        }

        let losses = usize::from(!is_letting_go);
        assert_eq!(
            heard.downs().len() - before,
            losses,
            "{case:?}: down events"
        );
        assert!(!adapter.is_linked(), "{case:?}: down");
    }

    script.dispose();
}

// spec 15.29
#[tokio::test]
async fn hands_on_what_came_before_a_packet_its_client_cannot_read_in_one_read_in_its_order_then_loses_its_link()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    // (i) an UNSUBACK of 0x01 no request awaits, its table's judge; (ii) a PUBLISH carrying property
    // 0x7F, its reader's own refusal
    let unreadables = [unsuback(0x7777, 0x01), unreadable_publish()];

    for (index, unreadable) in unreadables.into_iter().enumerate() {
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let publishing = spawn(adapter.publish(publication(name(), &[1])));
        let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
        let mut bytes = puback(sent.identifier(), 0);
        let payload = u8::try_from(index).unwrap();

        bytes.extend(inbox_publish(payload));
        bytes.extend(unreadable);
        link.send(bytes);
        assert!(link.closed(PATIENCE).await, "its network connection closed");
        assert_eq!(
            publishing.await.unwrap().unwrap(),
            BrokerPublished::Taken,
            "{index}: its PUBACK before it taken"
        );
        until(|| heard.downs().len() > index).await;
        assert_eq!(
            heard.downs(),
            vec![down(false); index + 1],
            "{index}: lost once"
        );
        assert_eq!(
            heard
                .messages()
                .iter()
                .map(|message| message.payload().to_vec())
                .collect::<Vec<_>>(),
            (0..=payload).map(|each| vec![each]).collect::<Vec<_>>(),
            "{index}: its PUBLISH before it handed on"
        );
        // ! nothing of its link handed on once its down was told
        rest(Duration::from_millis(30)).await;
        assert_eq!(
            heard.messages().len(),
            usize::from(payload) + 1,
            "{index}: nothing handed on after its down"
        );
        assert!(!link.kinds().contains(&Kind::Disconnect), "no DISCONNECT");
    }

    adapter.stop().await;
    script.dispose();
}

// spec 15.26
#[tokio::test]
async fn loses_its_link_once_as_its_network_connection_ends_after_its_connack_before_its_caller_resumes()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();

    // * the owner accepts its CONNACK and marks its link up in one turn; the caller leaves its
    // start future unpolled until the end of its network connection loses the link
    link.send(connack(&Connack::default()));
    until(|| adapter.is_linked()).await;
    assert!(
        adapter.is_linked(),
        "its CONNACK is accepted before the end"
    );
    link.end();
    until(|| !heard.downs().is_empty()).await;
    let outcome = crate::testing::patience(PATIENCE, starting).await.unwrap();

    assert!(
        outcome.is_ok(),
        "its accepted start keeps its outcome: {outcome:?}"
    );
    assert_eq!(heard.downs(), vec![down(false)], "lost once");
    assert!(heard.messages().is_empty(), "nothing handed on");
    assert!(!adapter.is_linked(), "down");
    assert_eq!(link.kinds(), vec![Kind::Connect], "no DISCONNECT");
    adapter.stop().await;
    script.dispose();
}

// spec 15.26, 15.29
#[tokio::test]
async fn fails_its_start_on_a_connack_that_refuses_or_says_maximum_qos_0_beside_a_packet_past_its_maximum_packet_size_in_one_read_naming_the_connack()
 {
    let script = script().await;
    let mut options = options_of(&script);

    options.maximum_packet_size = Some(1_100);

    let answers = [
        (
            Connack {
                reason_code: 0x86,
                ..Connack::default()
            },
            "CONNACK 0x86, Bad User Name or Password",
        ),
        (
            Connack {
                reason_code: 0x01,
                ..Connack::default()
            },
            "0x01",
        ),
        (
            Connack {
                maximum_qos: Some(0),
                ..Connack::default()
            },
            "Maximum QoS 0",
        ),
    ];

    for (answer, named) in answers {
        let adapter = adapter_of(&options);
        let heard = heard_of(&adapter);
        let starting = adapter.start(BrokerStart::default());
        let link = script.link(PATIENCE).await.unwrap();
        let mut bytes = connack(&answer);

        bytes.extend_from_slice(&[0x32, 0x80, 0x80, 0x80, 0x08]);
        link.send(bytes);

        let failed = crate::testing::patience(PATIENCE, starting)
            .await
            .unwrap()
            .unwrap_err();
        let message = message_of(&failed);

        assert!(message.contains(named), "{message}");
        assert!(
            !message.contains("past its Maximum Packet Size"),
            "its CONNACK names it, not the header: {message}"
        );
        assert!(link.closed(PATIENCE).await, "closed");
        assert_eq!(heard.downs(), Vec::new(), "no down");
        assert!(!adapter.is_linked(), "never up");
        assert_eq!(link.kinds(), vec![Kind::Connect], "no DISCONNECT");
        adapter.stop().await;
    }

    script.dispose();
}

/// A listener that settles each message as it hears it, so that one handed on writes its PUBACK.
#[derive(Default)]
struct Settling {
    messages: Mutex<Vec<BrokerMessage>>,
    downs: Mutex<Vec<BrokerDown>>,
}

impl BrokerListener for Settling {
    fn on_message(&self, message: &BrokerMessage) {
        self.messages.lock().unwrap().push(message.clone());
        message.settle();
    }

    fn on_down(&self, down: BrokerDown) {
        self.downs.lock().unwrap().push(down);
    }
}

// spec 15.26
#[tokio::test]
async fn fails_its_start_on_a_connack_that_refuses_says_session_present_1_or_says_maximum_qos_0_beside_a_pubrel_and_a_publish_of_qos_1_in_one_read_handing_nothing_on_and_acknowledging_nothing()
 {
    let script = script().await;
    let options = options_of(&script);
    let answers = [
        (
            connack(&Connack {
                reason_code: 0x86,
                ..Connack::default()
            }),
            "CONNACK 0x86, Bad User Name or Password",
            vec![Kind::Connect],
        ),
        // * alone told to its broker
        (
            vec![0x20, 0x03, 0x01, 0x00, 0x00],
            "Session Present 1",
            vec![Kind::Connect, Kind::Disconnect],
        ),
        (
            connack(&Connack {
                maximum_qos: Some(0),
                ..Connack::default()
            }),
            "Maximum QoS 0",
            vec![Kind::Connect],
        ),
    ];
    // * the PUBREL comes first: an adapter that stalled at the PUBLISH would never reach it
    let mut behind = vec![0x62, 0x02, 0x00, 0x07, 0x32, 0x10, 0x00, 0x0a];

    behind.extend_from_slice(b"bead/i/ada");
    behind.extend_from_slice(&[0x00, 0x07, 0x00, 0xff]);

    for (answer, named, kinds) in answers {
        let adapter = adapter_of(&options);
        let heard = Arc::new(Settling::default());

        adapter.listen(Arc::<Settling>::clone(&heard));

        let starting = adapter.start(BrokerStart::default());
        let link = script.link(PATIENCE).await.unwrap();
        let mut bytes = answer;

        bytes.extend_from_slice(&behind);
        link.send(bytes);

        let failed = crate::testing::patience(PATIENCE, starting)
            .await
            .unwrap()
            .unwrap_err();
        let message = message_of(&failed);

        assert!(message.contains(named), "{message}");
        assert!(link.closed(PATIENCE).await, "closed");
        rest(Duration::from_millis(50)).await;
        assert!(
            heard.messages.lock().unwrap().is_empty(),
            "nothing handed on"
        );
        assert!(heard.downs.lock().unwrap().is_empty(), "no down");
        assert!(!adapter.is_linked(), "never up");
        assert_eq!(link.kinds(), kinds, "nothing acknowledged");
        adapter.stop().await;
    }

    script.dispose();
}

// spec 15.26
#[tokio::test]
async fn stops_its_link_with_a_disconnect_of_0x00_after_its_connack_before_its_caller_resumes_its_start_succeeding_and_no_down_told()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();

    // * the owner accepts its CONNACK and marks its link up in one turn; the caller stops it
    // before it polls its start future
    link.send(connack(&Connack::default()));
    until(|| adapter.is_linked()).await;
    assert!(
        adapter.is_linked(),
        "its CONNACK is accepted before the stop"
    );
    crate::testing::patience(PATIENCE, adapter.stop())
        .await
        .unwrap();
    let outcome = crate::testing::patience(PATIENCE, starting).await.unwrap();

    assert!(
        outcome.is_ok(),
        "its accepted start keeps its outcome: {outcome:?}"
    );
    assert_eq!(
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0 },
        "a DISCONNECT of 0x00"
    );
    assert!(link.closed(PATIENCE).await, "closed");
    assert_eq!(
        link.kinds(),
        vec![Kind::Connect, Kind::Disconnect],
        "nothing else"
    );
    assert_eq!(heard.downs(), Vec::new(), "no down");
    script.dispose();
}

/// A listener whose first down starts its adapter again, keeping the future that start gives.
#[derive(Default)]
struct Restarting {
    adapter: Mutex<Option<MqttBrokerAdapter>>,
    downs: Mutex<Vec<BrokerDown>>,
    restarts: Mutex<Vec<BoxFuture<Result<(), BrokerError>>>>,
}

impl BrokerListener for Restarting {
    fn on_message(&self, _message: &BrokerMessage) {}

    fn on_down(&self, down: BrokerDown) {
        self.downs.lock().unwrap().push(down);

        let adapter = self.adapter.lock().unwrap().take();

        // * an operation takes effect as it is made: its future is kept, never polled here
        if let Some(adapter) = adapter {
            self.restarts
                .lock()
                .unwrap()
                .push(adapter.start(BrokerStart::default()));
        }
    }
}

// spec 15.26
#[tokio::test]
async fn takes_a_start_from_its_downs_listener_once_its_link_is_lost_beside_its_connack() {
    let script = script().await;
    let mut options = options_of(&script);

    options.maximum_packet_size = Some(1_100);

    let adapter = adapter_of(&options);
    let restarting = Arc::new(Restarting {
        adapter: Mutex::new(Some(adapter.clone())),
        ..Restarting::default()
    });

    adapter.listen(Arc::<Restarting>::clone(&restarting));

    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();
    let mut bytes = connack(&Connack::default());

    bytes.extend_from_slice(&[0x32, 0x80, 0x80, 0x80, 0x08]);
    link.send(bytes);
    assert!(link.closed(PATIENCE).await, "closed at its length");
    let outcome = crate::testing::patience(PATIENCE, starting).await.unwrap();

    assert!(
        outcome.is_ok(),
        "its CONNACK accepts its start: {outcome:?}"
    );
    assert_eq!(
        restarting.downs.lock().unwrap().clone(),
        vec![down(false)],
        "lost once"
    );

    // * the start its down's listener made was taken, not refused as up already: a second link
    // comes once its CONNECT is read
    let second = script.link(PATIENCE).await;

    assert!(
        second.is_ok_and(|link| link.connect().client_identifier == ID),
        "a CONNECT on a second link"
    );
    assert_eq!(restarting.restarts.lock().unwrap().len(), 1, "one restart");
    adapter.stop().await;
    restarting.restarts.lock().unwrap().clear();
    script.dispose();
}

// spec 15.21, 15.26
#[tokio::test]
async fn tells_its_link_taken_over_its_start_succeeding_on_a_disconnect_of_0x8e_beside_its_connack_in_one_read()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();
    let mut bytes = connack(&Connack::default());

    bytes.extend_from_slice(&disconnect(0x8E));
    link.send(bytes);
    link.end();
    until(|| !heard.downs().is_empty()).await;
    let outcome = crate::testing::patience(PATIENCE, starting).await.unwrap();

    assert!(
        outcome.is_ok(),
        "its CONNACK accepts its start: {outcome:?}"
    );
    assert_eq!(heard.downs(), vec![down(true)], "taken over");
    assert!(heard.messages().is_empty(), "nothing handed on");
    assert!(!adapter.is_linked(), "down");
    assert_eq!(link.kinds(), vec![Kind::Connect], "no DISCONNECT");
    adapter.stop().await;
    script.dispose();
}

// spec 15.30
#[tokio::test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test repeats its own string a bounded number of times"
)]
async fn announces_as_its_receive_bound_the_largest_payload_of_a_message_to_its_inbox_within_its_maximum_packet_size_a_life_counted()
 {
    let script = script().await;

    assert_eq!(
        adapter_of(&options_of(&script)).receive_bound(&topic(&["bead", "i", "server"])),
        16_777_188,
        "by default"
    );

    let mut options = options_of(&script);

    options.maximum_packet_size = Some(4_096);

    assert_eq!(
        adapter_of(&options).receive_bound(&topic(&["bead", "i", "peer"])),
        4_072,
        "its own"
    );
    // * a topic whose PUBLISH alone passes the bound leaves no payload any room
    assert_eq!(
        adapter_of(&options).receive_bound(&topic(&["bead", "i", &"p".repeat(4_096)])),
        0,
        "no room"
    );
    assert_eq!(MAXIMUM_PACKET_SIZE, 16_777_216, "16 MiB");

    // a bound whose receive bound is under 1,024 is refused as its participant is built, and one
    // past what MQTT 5 writes as the adapter is
    options.maximum_packet_size = Some(1_000);

    let refused = BrokerParticipant::new(
        Arc::new(adapter_of(&options)),
        &BrokerParticipantOptions::default(),
    )
    .unwrap_err();

    assert!(
        refused
            .message()
            .contains("a participant's inbox takes a parcel of 1,024 bytes at least"),
        "{refused}"
    );

    options.maximum_packet_size = Some(268_435_461);

    assert!(
        MqttBrokerAdapter::new(&options).is_err(),
        "past what MQTT 5 writes"
    );
}

// spec 15.26
#[tokio::test]
async fn tells_its_link_lost_once_and_nothing_of_a_lost_link_reaches_the_next_no_message_no_acknowledgement_no_pubacks_reason_no_quota()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let one = Connack {
        receive_maximum: Some(1),
        ..Connack::default()
    };
    let first = link_up((&adapter, &script), (&one, None)).await;

    first.send(publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        identifier: Some(5),
        payload: vec![1],
        ..Publish::default()
    }));
    until(|| !heard.messages().is_empty()).await;

    let pending = spawn(adapter.publish(publication(inbox(), &[1])));
    let waiting = spawn(adapter.publish(publication(inbox(), &[2])));
    let sent = first.next(Some(Kind::Publish), PATIENCE).await.unwrap();
    let failed_first = Arc::new(FailedFirst::default());

    *failed_first.held.lock().unwrap() = Some(adapter.publish(publication(inbox(), &[4])));
    adapter.listen(Arc::<FailedFirst>::clone(&failed_first));
    first.cut();
    assert!(pending.await.unwrap().is_err(), "the one sent failed");
    assert!(waiting.await.unwrap().is_err(), "the one waiting failed");
    until(|| !heard.downs().is_empty()).await;
    rest(Duration::from_millis(50)).await;
    assert_eq!(heard.downs(), vec![down(false)], "lost");
    // ! its loss told before what it held failed with it, so that a participant never takes that
    // failure for its broker's refusal (spec 15.21)
    assert_eq!(
        *failed_first.failed.lock().unwrap(),
        [false],
        "told before what it held failed"
    );

    // * the next link's quota is its own, and the former's message is acknowledged on none
    let second = link_up((&adapter, &script), (&one, None)).await;

    heard.messages()[0].settle();
    assert_eq!(adapter.unsettled(), 0, "none unsettled");
    // a PUBACK of the former's packet identifier taken as no reason of the next
    second.send(puback(sent.identifier(), 0x10));

    let next = spawn(adapter.publish(publication(inbox(), &[3])));
    let published = second.next(Some(Kind::Publish), PATIENCE).await.unwrap();

    second.send(puback(published.identifier(), 0));
    assert_eq!(
        next.await.unwrap().unwrap(),
        BrokerPublished::Taken,
        "taken"
    );
    rest(Duration::from_millis(50)).await;
    assert!(
        second.of(Kind::Puback).is_empty(),
        "no PUBACK of the former's"
    );
    assert_eq!(heard.downs().len(), 1, "told once");

    // a listener let go hears no loss after
    let later = Arc::new(Heard::default());
    let listener: Arc<dyn BrokerListener> = Arc::<Heard>::clone(&later);

    adapter.listen(Arc::clone(&listener));
    adapter.unlisten(&listener);
    second.cut();
    until(|| heard.downs().len() > 1).await;
    assert!(later.downs().is_empty(), "let go");
}

// spec 15.26
#[tokio::test]
async fn refuses_what_is_asked_while_its_link_is_down_and_leaves_no_library_to_reconnect_subscribe_again_or_hold_a_publication()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let not_up = "the link of ada is not up";

    assert_eq!(
        message_of(
            &adapter
                .publish(publication(inbox(), &[1]))
                .await
                .unwrap_err()
        ),
        not_up,
        "no publication"
    );
    assert_eq!(
        message_of(
            &adapter
                .subscribe(&inbox(), BrokerSubscription::default())
                .await
                .unwrap_err()
        ),
        not_up,
        "no subscription"
    );
    assert_eq!(
        message_of(&adapter.unsubscribe(&inbox()).await.unwrap_err()),
        not_up,
        "no unsubscription"
    );

    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let subscribing = spawn(adapter.subscribe(&inbox(), BrokerSubscription::default()));

    // one link at a time: a start of a link up is refused
    assert_eq!(
        message_of(&adapter.start(BrokerStart::default()).await.unwrap_err()),
        "the link of ada is up already",
        "one link at a time"
    );
    suback_of(&link, 1).await;
    subscribing.await.unwrap().unwrap();
    link.cut();
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(
        message_of(
            &adapter
                .publish(publication(inbox(), &[1]))
                .await
                .unwrap_err()
        ),
        not_up,
        "none once lost"
    );

    // no link comes of its own, and the next one subscribes nothing nor sends what was refused
    assert!(
        script.link(Duration::from_millis(1_500)).await.is_err(),
        "no link came"
    );

    let next = link_up((&adapter, &script), (&Connack::default(), None)).await;

    rest(Duration::from_millis(100)).await;
    assert_eq!(
        kinds_of(&next),
        vec![Kind::Connect],
        "nothing but its CONNECT"
    );
    adapter.stop().await;
}

fn signalled(publication: BrokerPublication, signal: &CancellationToken) -> BrokerPublication {
    let mut publication = publication;

    publication.signal = Some(signal.clone());

    publication
}

fn cancelled() -> CancellationToken {
    let signal = CancellationToken::new();

    signal.cancel();

    signal
}

// spec 15.26
#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "each give up of the sentence played in its order, as the other sides play it"
)]
async fn gives_up_a_start_a_subscription_or_a_publication_its_signal_aborts_a_publication_that_waits_on_its_quota_leaving_it_unsent_and_retires_its_link_where_what_it_asked_may_have_gone()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let given = CancellationToken::new();
    let starting = spawn(adapter.start(BrokerStart {
        will: None,
        signal: Some(given.clone()),
    }));

    let _held = script.link(PATIENCE).await.unwrap();
    given.cancel();
    assert!(starting.await.unwrap().is_err(), "given up");
    assert!(heard.downs().is_empty(), "no down");
    assert!(
        adapter
            .start(BrokerStart {
                will: None,
                signal: Some(cancelled()),
            })
            .await
            .is_err(),
        "given up already"
    );

    // a stop before its CONNACK ends the start, and one as it asks its password, too
    let stopped_early = spawn(adapter.start(BrokerStart::default()));

    let _held = script.link(PATIENCE).await.unwrap();
    adapter.stop().await;
    assert!(
        message_of(&stopped_early.await.unwrap().unwrap_err()).contains("before its CONNACK"),
        "ended"
    );

    let (answer, asking) = tokio::sync::watch::channel(None::<String>);
    let mut options = MqttBrokerAdapterOptions::new(script.url(), ID);

    options.password_provider = Some(provider_of(move |_signal| {
        let mut asking = asking.clone();

        Box::pin(async move {
            let answered = asking.wait_for(Option::is_some).await;

            Ok(answered.map_or_default(|held| held.clone().unwrap_or_default()))
        })
    }));

    let asked = adapter_of(&options);
    let asked_start = spawn(asked.start(BrokerStart::default()));

    rest(Duration::from_millis(20)).await;
    asked.stop().await;
    answer.send(Some(PASSWORD.to_owned())).ok();
    assert_eq!(
        message_of(&asked_start.await.unwrap().unwrap_err()),
        "the link of ada stopped as it started",
        "ended as it asked"
    );

    let link = link_up(
        (&adapter, &script),
        (
            &Connack {
                receive_maximum: Some(1),
                ..Connack::default()
            },
            None,
        ),
    )
    .await;
    let first = spawn(adapter.publish(publication(inbox(), &[1])));
    let leaving = CancellationToken::new();
    let waiting = spawn(adapter.publish(signalled(publication(inbox(), &[2]), &leaving)));

    link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
    leaving.cancel();
    assert!(waiting.await.unwrap().is_err(), "given up");

    // * its link kept: the first still awaits its PUBACK, and the next goes after it
    link.send(puback(sent_of(&link)[0].identifier(), 0));
    assert_eq!(
        first.await.unwrap().unwrap(),
        BrokerPublished::Taken,
        "taken"
    );
    rest(Duration::from_millis(50)).await;
    assert_eq!(sent_of(&link).len(), 1, "the second never sent");
    assert!(heard.downs().is_empty(), "no down");

    // a subscription given up once its SUBSCRIBE went retires its link
    let cancelling = CancellationToken::new();
    let subscribing = spawn(adapter.subscribe(
        &inbox(),
        BrokerSubscription {
            group: None,
            signal: Some(cancelling.clone()),
        },
    ));

    link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();
    cancelling.cancel();
    assert!(subscribing.await.unwrap().is_err(), "given up");
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(heard.downs(), vec![down(false)], "retired");
    assert!(link.closed(PATIENCE).await, "closed");

    // and a signal cancelled already sends nothing
    let again = link_up((&adapter, &script), (&Connack::default(), None)).await;

    assert!(
        adapter
            .subscribe(
                &inbox(),
                BrokerSubscription {
                    group: None,
                    signal: Some(cancelled()),
                }
            )
            .await
            .is_err(),
        "no subscription"
    );
    assert!(
        adapter
            .publish(signalled(publication(inbox(), &[1]), &cancelled()))
            .await
            .is_err(),
        "no publication"
    );
    rest(Duration::from_millis(50)).await;
    assert_eq!(kinds_of(&again), vec![Kind::Connect], "nothing sent");

    // and a publication given up once its PUBLISH went retires its link, too
    let abandoned = CancellationToken::new();
    let publishing = spawn(adapter.publish(signalled(publication(inbox(), &[3]), &abandoned)));

    again.next(Some(Kind::Publish), PATIENCE).await.unwrap();
    abandoned.cancel();
    assert!(publishing.await.unwrap().is_err(), "given up");
    until(|| heard.downs().len() > 1).await;
    assert_eq!(heard.downs(), vec![down(false), down(false)], "retired");
    assert!(again.closed(PATIENCE).await, "closed");
    adapter.stop().await;
}

// ── Its password ─────────────────────────────────────────────────────────────────────────────

// spec 15.26: on threads of their own, the provider is asked outside the application's call to
// start, which a mark of that call's own thread shows
#[tokio::test(flavor = "multi_thread")]
async fn asks_its_password_provider_outside_the_call_to_start_before_the_start_settles() {
    thread_local! {
        // whether the application's call to start runs on this thread
        static IS_CALLING: Cell<bool> = const { Cell::new(false) };
    }

    let script = script().await;
    let asked: Arc<Mutex<Vec<bool>>> = Arc::default();
    let asking = Arc::clone(&asked);
    let mut options = MqttBrokerAdapterOptions::new(script.url(), ID);

    options.password_provider = Some(provider_of(move |_signal| {
        asking.lock().unwrap().push(IS_CALLING.get());

        Box::pin(async { Ok(PASSWORD.to_owned()) })
    }));

    let adapter = adapter_of(&options);

    IS_CALLING.set(true);

    let starting = adapter.start(BrokerStart::default());

    IS_CALLING.set(false);

    let link = script.link(PATIENCE).await.unwrap();

    link.send(connack(&Connack::default()));
    starting.await.unwrap();

    // read once the start settled: a provider not asked yet would pass a read before it
    assert_eq!(*asked.lock().unwrap(), [false], "asked once, outside");
    adapter.stop().await;
}

#[tokio::test]
async fn fails_its_start_once_its_password_provider_outlives_its_connect_timeout_and_takes_no_late_answer()
 {
    let script = script().await;
    let clock = SteppingClock::new(std::time::UNIX_EPOCH);
    let (late, answered) = tokio::sync::watch::channel(None::<String>);
    let mut options = MqttBrokerAdapterOptions::new(script.url(), ID);

    options.connect_timeout = Some(Duration::from_millis(200));
    options.clock = Some(Arc::<SteppingClock>::clone(&clock));
    options.password_provider = Some(provider_of(move |_signal| {
        let mut answered = answered.clone();

        Box::pin(async move {
            let answer = answered.wait_for(Option::is_some).await;

            Ok(answer.map_or_default(|held| held.clone().unwrap_or_default()))
        })
    }));

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let failing = spawn(adapter.start(BrokerStart::default()));

    until(|| clock.dues().contains(&Duration::from_millis(200))).await;
    assert!(
        clock.dues().contains(&Duration::from_millis(200)),
        "its start armed"
    );
    clock.advance(Duration::from_millis(199)).await;
    assert!(!failing.is_finished(), "its password still awaited");
    clock.advance(Duration::from_millis(1)).await;

    let failed = failing.await.unwrap().unwrap_err();

    assert!(matches!(failed, BrokerError::Failed { .. }), "failed");
    assert_eq!(
        message_of(&failed),
        "the link of ada had no password within 200 ms, its connectTimeout",
        "naming its connect timeout"
    );

    // * its answer, come too late, opens no network connection
    late.send(Some(PASSWORD.to_owned())).ok();
    assert!(
        script.link(Duration::from_millis(300)).await.is_err(),
        "no link came"
    );
    assert!(
        !adapter.is_linked() && heard.downs().is_empty(),
        "not linked"
    );

    // * one connect timeout from its start's call: its CONNACK waits what its ask left of it
    let mut slow = MqttBrokerAdapterOptions::new(script.url(), ID);
    let provider_clock = Arc::clone(&clock);

    slow.connect_timeout = Some(Duration::from_millis(600));
    slow.clock = Some(Arc::<SteppingClock>::clone(&clock));
    slow.password_provider = Some(provider_of(move |_signal| {
        let clock = Arc::clone(&provider_clock);

        Box::pin(async move {
            let answered = CancellationToken::new();
            let firing = answered.clone();
            let timer = clock
                .arm(
                    Schedule::Once(Duration::from_millis(450)),
                    Box::new(move || {
                        firing.cancel();
                    }),
                )
                .unwrap();

            answered.cancelled().await;
            timer.cancel();

            Ok(PASSWORD.to_owned())
        })
    }));

    let slow = adapter_of(&slow);
    let began = clock.monotonic();
    let waiting = spawn(slow.start(BrokerStart::default()));

    until(|| clock.dues().contains(&Duration::from_millis(450))).await;
    assert!(
        clock.dues().contains(&Duration::from_millis(450)),
        "its provider armed"
    );
    clock.advance(Duration::from_millis(449)).await;
    assert!(!waiting.is_finished(), "its password still awaited");
    clock.advance(Duration::from_millis(1)).await;
    let _held = script.link(PATIENCE).await.unwrap();
    clock.advance(Duration::from_millis(149)).await;
    assert!(!waiting.is_finished(), "its CONNACK still awaited");
    clock.advance(Duration::from_millis(1)).await;

    let failed = message_of(&waiting.await.unwrap().unwrap_err());

    assert!(
        failed.contains("the link of ada had no CONNACK within 600 ms, its connectTimeout"),
        "{failed}"
    );
    assert_eq!(
        clock.monotonic().saturating_sub(began),
        Duration::from_millis(600),
        "one connect timeout from its call"
    );
}

#[tokio::test]
async fn ends_its_start_once_stopped_as_its_password_is_asked_and_links_at_the_next_start_asked_anew()
 {
    let script = script().await;
    let asked = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&asked);
    let mut options = MqttBrokerAdapterOptions::new(script.url(), ID);

    options.password_provider = Some(provider_of(move |_signal| {
        let asked = counted.fetch_add(1, Ordering::SeqCst).saturating_add(1);

        // * the first ask never answers, nor hears its signal
        if asked == 1 {
            Box::pin(core::future::pending())
        } else {
            Box::pin(async move { Ok(format!("{PASSWORD}-{asked}")) })
        }
    }));

    let adapter = adapter_of(&options);
    let starting = spawn(adapter.start(BrokerStart::default()));

    until(|| asked.load(Ordering::SeqCst) == 1).await;
    adapter.stop().await;

    let failed = starting.await.unwrap().unwrap_err();

    assert!(matches!(failed, BrokerError::Failed { .. }), "failed");
    assert_eq!(
        message_of(&failed),
        "the link of ada stopped as it started",
        "ended"
    );
    assert!(
        script.link(Duration::from_millis(200)).await.is_err(),
        "no link came"
    );

    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    assert_eq!(
        link.connect().password.as_deref(),
        Some(format!("{PASSWORD}-2").as_bytes()),
        "asked anew"
    );
    assert_eq!(
        (asked.load(Ordering::SeqCst), adapter.is_linked()),
        (2, true),
        "linked"
    );
    adapter.stop().await;
}

// spec 15.26
#[tokio::test]
async fn settles_its_mqtt_stop_though_the_caller_of_a_start_it_fails_waits_for_it() {
    for is_asking_password in [true, false] {
        let script = script().await;
        let asked = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&asked);
        let mut options = options_of(&script);

        if is_asking_password {
            options.password = None;
            options.password_provider = Some(provider_of(move |_signal| {
                counted.fetch_add(1, Ordering::SeqCst);

                Box::pin(core::future::pending())
            }));
        }

        let adapter = adapter_of(&options);
        let (stopping, stop) = tokio::sync::oneshot::channel();
        let starting = adapter.start(BrokerStart::default());
        let waited = spawn(async move {
            let failed = starting.await.unwrap_err();
            let stop: BoxFuture<()> = stop.await.unwrap();

            stop.await;

            message_of(&failed)
        });
        let mut held = None;

        if is_asking_password {
            until(|| asked.load(Ordering::SeqCst) == 1).await;
        } else {
            held = Some(script.link(PATIENCE).await.unwrap());
        }

        assert!(stopping.send(adapter.stop()).is_ok(), "waited for");

        let said = within(waited).await.unwrap();

        assert!(said.contains("stopped"), "{said}");
        drop(held);
    }
}

#[tokio::test]
async fn ends_its_start_at_its_own_cancellation_as_its_password_is_asked() {
    let script = script().await;
    let signals = Arc::new(Mutex::new(Vec::<CancellationToken>::new()));
    let held = Arc::clone(&signals);
    let mut options = MqttBrokerAdapterOptions::new(script.url(), ID);

    options.password_provider = Some(provider_of(move |signal| {
        held.lock().unwrap().push(signal);

        Box::pin(core::future::pending())
    }));

    let adapter = adapter_of(&options);
    let given = CancellationToken::new();
    let starting = spawn(adapter.start(BrokerStart {
        will: None,
        signal: Some(given.clone()),
    }));

    until(|| signals.lock().unwrap().len() == 1).await;
    assert!(
        !signals.lock().unwrap()[0].is_cancelled(),
        "live while it asks"
    );
    given.cancel();
    assert!(
        message_of(&starting.await.unwrap().unwrap_err()).contains("was cancelled"),
        "cancelled"
    );
    // * its provider's signal cancelled with it
    until(|| signals.lock().unwrap()[0].is_cancelled()).await;
    assert!(
        signals.lock().unwrap()[0].is_cancelled(),
        "cancelled with it"
    );
    assert!(
        script.link(Duration::from_millis(200)).await.is_err(),
        "no link came"
    );

    // and a signal cancelled already asks nothing
    assert!(
        message_of(
            &adapter
                .start(BrokerStart {
                    will: None,
                    signal: Some(cancelled()),
                })
                .await
                .unwrap_err()
        )
        .contains("was cancelled"),
        "cancelled already"
    );
    assert_eq!(signals.lock().unwrap().len(), 1, "asked once");
}

#[derive(Debug)]
struct VaultDown;

impl core::fmt::Display for VaultDown {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.write_str("the vault is down")
    }
}

impl std::error::Error for VaultDown {}

#[tokio::test]
async fn fails_its_start_when_its_password_provider_throws_its_throw_the_cause() {
    let script = script().await;

    // * as it is called, or as it answers
    for provider in [
        provider_of(|_signal| Box::pin(core::future::ready(Err(Box::new(VaultDown).into())))),
        provider_of(|_signal| {
            Box::pin(async {
                rest(Duration::from_millis(10)).await;

                Err(Box::new(VaultDown).into())
            })
        }),
    ] {
        let mut options = MqttBrokerAdapterOptions::new(script.url(), ID);

        options.password_provider = Some(provider);

        let adapter = adapter_of(&options);
        let failed = adapter.start(BrokerStart::default()).await.unwrap_err();

        assert_eq!(
            message_of(&failed),
            "the password provider failed",
            "failed"
        );
        assert_eq!(
            std::error::Error::source(&failed).map(ToString::to_string),
            Some("the vault is down".to_owned()),
            "its throw the cause"
        );
        assert!(!adapter.is_linked(), "not linked");
    }

    assert!(
        script.link(Duration::from_millis(200)).await.is_err(),
        "no link came"
    );
}

#[tokio::test]
async fn refuses_a_password_that_is_empty_or_holds_a_nul_as_built_or_as_answered() {
    let script = script().await;
    let refusal = "a password is a non-empty string holding no NUL";

    for password in [String::new(), format!("{PASSWORD}\0")] {
        let mut options = MqttBrokerAdapterOptions::new(script.url(), ID);

        options.password = Some(password.clone());

        let built = MqttBrokerAdapter::new(&options).unwrap_err();

        assert_eq!(built.message(), refusal, "as built");

        let mut answering = MqttBrokerAdapterOptions::new(script.url(), ID);

        answering.password_provider = Some(provider_of(move |_signal| {
            let password = password.clone();

            Box::pin(async move { Ok(password) })
        }));

        let answered = adapter_of(&answering)
            .start(BrokerStart::default())
            .await
            .unwrap_err();

        assert!(
            matches!(&answered, BrokerError::Refused(refused) if refused.message() == refusal),
            "as answered: {answered}"
        );
    }

    assert!(
        script.link(Duration::from_millis(200)).await.is_err(),
        "no link came"
    );
}

#[tokio::test]
async fn aborts_its_password_providers_signal_once_its_start_ends_linked_or_not() {
    let script = script().await;
    let signals = Arc::new(Mutex::new(Vec::<CancellationToken>::new()));
    let held = Arc::clone(&signals);
    let mut options = MqttBrokerAdapterOptions::new(script.url(), ID);

    options.password_provider = Some(provider_of(move |signal| {
        held.lock().unwrap().push(signal);

        Box::pin(async { Ok(PASSWORD.to_owned()) })
    }));

    let adapter = adapter_of(&options);
    let starting = spawn(adapter.start(BrokerStart::default()));
    let link = script.link(PATIENCE).await.unwrap();

    // * live while its start is under way
    assert!(!signals.lock().unwrap()[0].is_cancelled(), "live");
    link.send(connack(&Connack::default()));
    starting.await.unwrap().unwrap();
    until(|| signals.lock().unwrap()[0].is_cancelled()).await;
    assert!(
        signals.lock().unwrap()[0].is_cancelled() && adapter.is_linked(),
        "cancelled, linked"
    );
    adapter.stop().await;

    // and a start its CONNACK refuses
    let refusing = spawn(adapter.start(BrokerStart::default()));
    let refused = script.link(PATIENCE).await.unwrap();

    refused.send(connack(&Connack {
        reason_code: 0x86,
        ..Connack::default()
    }));
    assert!(
        message_of(&refusing.await.unwrap().unwrap_err()).contains("Bad User Name or Password"),
        "refused"
    );
    until(|| {
        signals
            .lock()
            .unwrap()
            .get(1)
            .is_some_and(CancellationToken::is_cancelled)
    })
    .await;
    assert_eq!(
        signals
            .lock()
            .unwrap()
            .iter()
            .map(CancellationToken::is_cancelled)
            .collect::<Vec<_>>(),
        vec![true, true],
        "each cancelled"
    );
}

#[tokio::test]
async fn refuses_a_password_beside_a_client_certificate_and_both_a_password_and_its_provider() {
    let script = script().await;
    let secured = "mqtts://127.0.0.1:8883";
    let provider = provider_of(|_signal| Box::pin(async { Ok(PASSWORD.to_owned()) }));
    let certificate = tls::pki_client().unwrap();
    let refusals: Vec<String> = [
        (true, false, true),
        (false, true, true),
        (true, true, false),
        // * both, and a certificate: the first refusal, in one order on every side
        (true, true, true),
    ]
    .into_iter()
    .map(|(password, provided, certified)| {
        let mut options = MqttBrokerAdapterOptions::new(secured, ID);

        options.password = password.then(|| PASSWORD.to_owned());
        options.password_provider = provided.then(|| Arc::clone(&provider));
        options.tls = certified.then(|| certificate.clone());

        MqttBrokerAdapter::new(&options)
            .unwrap_err()
            .message()
            .to_owned()
    })
    .collect();

    assert_eq!(
        refusals,
        vec![
            "a link authenticates by its client certificate or by a password, not both",
            "a link authenticates by its client certificate or by a password, not both",
            "a link takes a password or a password provider, not both",
            "a link takes a password or a password provider, not both",
        ],
        "each refused"
    );

    // neither: its User Name, its id, with no Password
    let bare = adapter_of(&MqttBrokerAdapterOptions::new(script.url(), ID));
    let link = link_up((&bare, &script), (&Connack::default(), None)).await;

    assert_eq!(
        link.connect().user_name.as_deref(),
        Some(ID),
        "its User Name"
    );
    assert_eq!(link.connect().password, None, "no Password");
    bare.stop().await;
}

// spec 15.39
#[tokio::test]
async fn takes_a_password_beside_tls_that_names_authorities_alone() {
    let provider = provider_of(|_signal| Box::pin(async { Ok(PASSWORD.to_owned()) }));
    let authorities = TlsOptions {
        authorities: Some(tls::pki("root.pem").unwrap()),
        ..TlsOptions::default()
    };

    // built over mqtts and wss, never started: no broker is needed
    for url in ["mqtts://127.0.0.1:8883", "wss://127.0.0.1:8884/mqtt"] {
        for provided in [false, true] {
            let mut options = MqttBrokerAdapterOptions::new(url, ID);

            options.tls = Some(authorities.clone());

            if provided {
                options.password_provider = Some(Arc::clone(&provider));
            } else {
                options.password = Some(PASSWORD.to_owned());
            }

            let refused = MqttBrokerAdapter::new(&options).err();

            assert!(refused.is_none(), "{url}, provided {provided}: {refused:?}");
        }
    }
}

// a secret no refusal may hold
const SECRET: &str = "probe-secret-7f3a";

const IN_THE_CLEAR: &str = "a password crosses off the machine under TLS or over a leg secured elsewhere: link over mqtts or wss, or to a host on the loopback, or say its leg is secured elsewhere";

const HOLDS_USER_INFORMATION: &str =
    "a broker's URL holds no user information: its id is its user, and its password its own";

fn refusal_of(options: &MqttBrokerAdapterOptions) -> Option<String> {
    MqttBrokerAdapter::new(options)
        .err()
        .map(|refused| refused.message().to_owned())
}

// spec 15.26
#[tokio::test]
async fn refuses_a_password_or_its_provider_over_mqtt_or_ws_off_the_loopback_after_its_passwords_other_refusals_and_its_hosts()
 {
    let asked = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&asked);
    let provider = provider_of(move |_signal| {
        counted.fetch_add(1, Ordering::SeqCst);

        Box::pin(async { Ok(SECRET.to_owned()) })
    });
    let given = |url: &str, provided: bool| {
        let mut options = MqttBrokerAdapterOptions::new(url, ID);

        if provided {
            options.password_provider = Some(Arc::clone(&provider));
        } else {
            options.password = Some(SECRET.to_owned());
        }

        options
    };

    // * refused as it is built: no socket, no task, its provider never asked
    for url in [
        "mqtt://broker.example:1883",
        "mqtt://10.0.0.1:1883",
        "ws://broker.example/mqtt",
        "ws://10.0.0.1/mqtt",
    ] {
        for provided in [false, true] {
            assert_eq!(
                refusal_of(&given(url, provided)).as_deref(),
                Some(IN_THE_CLEAR),
                "{url}, provided {provided}"
            );
        }
    }

    assert_eq!(asked.load(Ordering::SeqCst), 0, "its provider never asked");

    // under TLS, or to the loopback, it is built
    for url in [
        "mqtts://broker.example",
        "wss://broker.example/mqtt",
        "mqtt://127.0.0.1",
        "mqtt://localhost",
        "mqtt://[::1]",
    ] {
        let refused = refusal_of(&given(url, false));

        assert!(refused.is_none(), "{url}: {refused:?}");
    }

    // after its password's other refusals: both given are refused as both
    let mut both = given("mqtt://broker.example", false);

    both.password_provider = Some(Arc::clone(&provider));
    assert_eq!(
        refusal_of(&both).as_deref(),
        Some("a link takes a password or a password provider, not both"),
        "both"
    );

    // and a password that is none
    let mut none = given("mqtt://broker.example", false);

    none.password = Some(String::new());
    assert_eq!(
        refusal_of(&none).as_deref(),
        Some("a password is a non-empty string holding no NUL"),
        "none"
    );

    // and after its host's: one no host name holds is refused in words of its own, never the secret
    let unnamed = refusal_of(&given("mqtt://foo.123:1883", false)).unwrap();

    assert_ne!(unnamed, IN_THE_CLEAR, "its host refused first");
    assert!(!unnamed.contains(SECRET), "{unnamed}: no password");
    assert_eq!(asked.load(Ordering::SeqCst), 0, "its provider never asked");
}

// spec 15.26
#[tokio::test]
async fn takes_a_password_over_mqtt_or_ws_off_the_loopback_where_its_application_says_its_leg_is_secured_elsewhere_its_leg_still_in_the_clear()
 {
    let provider = provider_of(|_signal| Box::pin(async { Ok(SECRET.to_owned()) }));
    let given = |url: &str, (provided, secured_elsewhere): (bool, bool)| {
        let mut options = MqttBrokerAdapterOptions::new(url, ID);

        if provided {
            options.password_provider = Some(Arc::clone(&provider));
        } else {
            options.password = Some(SECRET.to_owned());
        }

        options.secured_elsewhere = Some(secured_elsewhere);

        options
    };

    // * built, its leg still in the clear: the word lifts the refusal alone
    for url in ["mqtt://broker.example", "ws://10.0.0.1/mqtt"] {
        for provided in [false, true] {
            assert!(
                !adapter_of(&given(url, (provided, true))).is_secure(),
                "{url}, provided {provided}: in the clear"
            );
        }
    }

    // false is unsaid: refused off the loopback, and never under TLS
    assert_eq!(
        refusal_of(&given("mqtt://broker.example", (false, false))).as_deref(),
        Some(IN_THE_CLEAR),
        "unsaid"
    );
    assert!(
        adapter_of(&given("mqtts://broker.example", (false, false))).is_secure(),
        "under TLS"
    );
}

// spec 15.26
#[tokio::test]
async fn refuses_a_url_that_holds_user_information_before_its_scheme_naming_nothing_of_it() {
    let backslash = char::from(92_u8);
    let tab = char::from(9_u8);
    let no_break = char::from(0xa0_u8);
    let byte_order_mark = char::from_u32(0xfeff).unwrap();
    let cases: [(String, Option<char>); 20] = [
        (format!("mqtt://user:{SECRET}@broker.example:1883"), None),
        ("mqtt://user@broker.example".to_owned(), None),
        ("mqtt://@broker.example:1883".to_owned(), None),
        (format!("mqtt://:{SECRET}@broker.example"), None),
        // on the loopback
        (format!("mqtt://user:{SECRET}@127.0.0.1:1883"), None),
        (format!("mqtt://user:{SECRET}@[::1]junk:1884"), None),
        (format!("ws://user:{SECRET}@broker.example/mqtt"), None),
        (
            format!("ws:{backslash}{backslash}user:{SECRET}@broker.example/mqtt"),
            Some(backslash),
        ),
        (format!("MQTT://user:{SECRET}@broker.example"), None),
        // which its scheme would refuse
        (format!("http://user:{SECRET}@broker.example"), None),
        (format!("mqtt:user:{SECRET}@broker.example"), None),
        (
            format!("mqtt:/{tab}/user:{SECRET}@broker.example"),
            Some(tab),
        ),
        (format!("ws:user:{SECRET}@broker.example/mqtt"), None),
        // * the second span alone: a network-path reference (RFC 3986 §4.2)
        ("//user@broker.example:1883".to_owned(), None),
        (" //user@broker.example:1883".to_owned(), None),
        (
            format!("{no_break}//user@broker.example:1883"),
            Some(no_break),
        ),
        (
            format!("{byte_order_mark}//user@broker.example:1883"),
            Some(byte_order_mark),
        ),
        // * the first span alone
        (format!("a/b://user:{SECRET}@broker.example"), None),
        // a space in its host, and a backslash before its `@`
        (format!("mqtt://user:{SECRET}@broker example:1883"), None),
        (
            format!("mqtt://user:{SECRET}{backslash}@broker.example"),
            Some(backslash),
        ),
    ];

    for (url, held) in cases {
        if let Some(held) = held {
            assert!(
                url.contains(held),
                "{url:?} holds U+{:04X}",
                u32::from(held)
            );
        }

        let refused = refusal_of(&MqttBrokerAdapterOptions::new(url.as_str(), ID));

        assert_eq!(refused.as_deref(), Some(HOLDS_USER_INFORMATION), "{url:?}");

        let refused = refused.unwrap_or_default();

        assert!(
            !refused.contains(SECRET) && !refused.contains(url.as_str()),
            "{url:?}: nothing of it"
        );
    }

    // an `@` in its query is no user information
    let refused = refusal_of(&MqttBrokerAdapterOptions::new(
        "ws://127.0.0.1:9001/mqtt?x=a@b",
        ID,
    ));

    assert!(refused.is_none(), "{refused:?}");
}

#[tokio::test]
async fn is_secure_over_mqtts_and_wss_and_over_mqtt_and_ws_to_the_loopback_alone() {
    let secure_of = |url: &str| adapter_of(&MqttBrokerAdapterOptions::new(url, ID)).is_secure();

    assert_eq!(
        [
            "mqtts://broker.example:8883",
            "wss://broker.example/mqtt",
            "mqtt://127.0.0.1:1883",
            "ws://localhost:9001/mqtt",
            "mqtt://[::1]:1883",
            "mqtt://LOCALHOST:1883",
            "mqtt://127.1:1883",
            "ws://local%68ost:9001/mqtt",
            "mqtt://broker.example:1883",
            "ws://broker.example/mqtt",
        ]
        .map(secure_of),
        [true, true, true, true, true, true, true, true, false, false],
        "secure"
    );

    // what is none of its four is refused as it is built, and so is an IPv6 address followed by
    // anything but its port (RFC 3986 §3.2.2), and an id that is none
    for (id, url) in [
        (ID, "http://broker.example"),
        (ID, "no url"),
        (ID, "mqtt://[::1]junk:1884"),
        (ID, "mqtt://[::1]junk"),
        (ID, "ws://[::1]junk/mqtt"),
        (ID, "mqtt://user@[::1]junk:1884"),
        ("", "mqtt://127.0.0.1"),
    ] {
        assert!(
            MqttBrokerAdapter::new(&MqttBrokerAdapterOptions::new(url, id)).is_err(),
            "{url}: refused"
        );
    }
}

// what a call refused as it is asked said, as it was first polled
fn refused_at_once<T: core::fmt::Debug>(asked: BoxFuture<Result<T, BrokerError>>) -> String {
    match futures_util::FutureExt::now_or_never(asked) {
        Some(Err(refused)) => refused.to_string(),
        other => panic!("refused as it is asked: {other:?}"),
    }
}

// spec 15.16, 15.24
#[tokio::test]
async fn refuses_as_it_is_asked_a_publish_or_a_subscribe_to_a_topic_that_is_not_of_tokens_and_sends_neither()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));

    // * refused first, its link not up: no word of its topic
    assert_eq!(
        refused_at_once(adapter.publish(publication(topic(&["bead", "i", "a/b"]), &[0]))),
        "a publication to a topic that is not of tokens",
        "refused before its link"
    );

    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    // * each refused at once: the next PUBLISH its broker reads is the one after them
    for refused in [
        topic(&["bead", "i", "a/b"]),
        topic(&["bead", "i", "+"]),
        topic(&["bead", "i", ""]),
    ] {
        assert_eq!(
            refused_at_once(adapter.publish(publication(refused.clone(), &[1]))),
            "a publication to a topic that is not of tokens",
            "{refused:?}"
        );
    }

    let publishing = spawn(adapter.publish(publication(inbox(), &[2])));
    let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

    link.send(puback(sent.identifier(), 0));
    assert_eq!(
        publishing.await.unwrap().unwrap(),
        BrokerPublished::Taken,
        "taken"
    );

    // and the next SUBSCRIBE its broker reads is the one after the refused, a group's among them
    assert_eq!(
        refused_at_once(
            adapter.subscribe(&topic(&["bead", "i", "#"]), BrokerSubscription::default())
        ),
        "a subscription to a topic that is not of tokens",
        "a wildcard refused"
    );
    assert_eq!(
        refused_at_once(adapter.subscribe(&topic(&["bead", "s", "a.b"]), group("interop"))),
        "a subscription to a topic that is not of tokens",
        "a group's refused"
    );

    let subscribing = spawn(adapter.subscribe(&inbox(), BrokerSubscription::default()));

    suback_of(&link, 1).await;
    subscribing.await.unwrap().unwrap();
    assert_eq!(
        link.of(Kind::Publish)
            .iter()
            .filter_map(|sent| sent.publish().map(|publish| publish.topic.clone()))
            .collect::<Vec<_>>(),
        ["bead/i/ada"],
        "the PUBLISH after the refused alone"
    );
    assert_eq!(
        link.of(Kind::Subscribe)
            .iter()
            .flat_map(Scripted::filters)
            .collect::<Vec<_>>(),
        ["bead/i/ada"],
        "the SUBSCRIBE after the refused alone"
    );
    assert_eq!(
        unsubacked_of(&link, adapter.stop()).await,
        ["bead/i/ada"],
        "its subscription let go"
    );
}

// ── Its stop and its ends, a broker's side read raw (spec 15.26) ─────────────────────────────

// what a broker waits in real time to see nothing come
const QUIET: Duration = Duration::from_millis(250);

// what a test waits past a settle for a down that would come late, and at most for what comes at once
const LATE: Duration = Duration::from_millis(1_500);

const MEBIBYTE: usize = 1_048_576;

type Publishing = JoinHandle<Result<BrokerPublished, BrokerError>>;

/// How a broker's reads of its connection ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::mqtt) enum ReadEnd {
    /// Its client's end of writing, under TLS its `close_notify` first.
    Fin,
    /// Under TLS, its client's end of writing with no `close_notify`.
    Unannounced,
    Reset,
}

// how `read`, one read of a socket, ended it; none where it read more
fn end_of(read: &std::io::Result<usize>) -> Option<ReadEnd> {
    match read {
        Ok(0) => Some(ReadEnd::Fin),
        Ok(_) => None,
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => {
            Some(ReadEnd::Unannounced)
        }
        Err(_) => Some(ReadEnd::Reset),
    }
}

/// The first packet of `bytes`, whole; none while it is cut short.
fn first_packet_of(bytes: &[u8]) -> Option<&[u8]> {
    let mut length = 0_usize;

    for (byte, (shift, head)) in bytes.iter().skip(1).zip([(0, 2), (7, 3), (14, 4), (21, 5)]) {
        length |= usize::from(byte & 0x7F) << shift;

        if byte & 0x80 == 0 {
            return bytes.get(..length.saturating_add(head));
        }
    }

    None
}

/// The Packet Identifier of `packet`, a SUBSCRIBE or an UNSUBSCRIBE of one filter.
fn identifier_of(packet: &[u8]) -> u16 {
    u16::from_be_bytes([packet[2], packet[3]])
}

/// The payload of `packet`, a PUBLISH whole, its properties under 128 bytes.
fn payload_of(packet: &[u8]) -> &[u8] {
    assert_eq!(packet[0] >> 4, 3, "a PUBLISH, not {:02x}", packet[0]);

    // its length's last byte, then what follows its fixed header
    let last = packet[1..].iter().position(|byte| byte & 0x80 == 0);
    let rest = &packet[1..][last.unwrap()..][1..];
    let topic = usize::from(u16::from_be_bytes([rest[0], rest[1]]));
    let identifier = if packet[0] & 0x06 == 0 { 0 } else { 2 };
    let properties = &rest[2..][topic..][identifier..];

    &properties[1..][usize::from(properties[0])..]
}

/// A publication of a MiB to its inbox, each byte `index`.
fn mebibyte_of(index: u8) -> BrokerPublication {
    BrokerPublication::new(inbox(), Bytes::from(vec![index; MEBIBYTE]))
}

/// Each of `packets` a PUBLISH of `mebibyte_of`, in their order from the first and fewer than 64,
/// each of `taken` among them.
fn assert_mebibytes(packets: &[Vec<u8>], taken: &[usize]) {
    for (index, packet) in packets.iter().enumerate() {
        let payload = payload_of(packet);

        assert_eq!(payload.len(), MEBIBYTE, "whole, none but them");
        assert_eq!(usize::from(payload[0]), index, "in their order");
    }

    assert!(packets.len() < 64, "the packets queued behind dropped");
    assert!(
        taken.iter().all(|index| *index < packets.len()),
        "{taken:?} taken, {} read",
        packets.len()
    );
}

/// Which of `publishings` were taken, by their index, each settled.
async fn taken_of(publishings: Vec<Publishing>) -> Vec<usize> {
    let mut taken = Vec::new();

    for (index, publishing) in publishings.into_iter().enumerate() {
        let outcome = crate::testing::patience(PATIENCE, publishing).await;

        if outcome.expect("settled").unwrap().is_ok() {
            taken.push(index);
        }
    }

    taken
}

/// What `publishing` failed with, its link ended.
async fn failure_of(publishing: Publishing) -> String {
    let outcome = crate::testing::patience(PATIENCE, publishing).await;

    message_of(&outcome.expect("settled").unwrap().unwrap_err())
}

/// `stopping` settled at once.
async fn settled(stopping: JoinHandle<()>) {
    crate::testing::patience(LATE, stopping)
        .await
        .expect("its stop settled")
        .unwrap();
}

/// A start of `adapter` refused, its stop under way.
async fn refuses_a_start(adapter: &MqttBrokerAdapter) {
    let refused = crate::testing::patience(PATIENCE, adapter.start(BrokerStart::default()))
        .await
        .unwrap()
        .unwrap_err();

    assert_eq!(message_of(&refused), "the link of ada is up already");
}

/// Packets its client cannot read, its Maximum Packet Size of 1,024 (spec 15.29): one of the
/// reserved type 0, a PUBACK of a code under 0x80 its table does not name, a PUBLISH past its
/// bound.
fn unreadable_packets() -> [Vec<u8>; 3] {
    [
        vec![0, 0],
        puback(1, 1),
        publish(&Publish {
            topic: "bead/i/ada".to_owned(),
            payload: vec![7; 2_048],
            ..Publish::default()
        }),
    ]
}

trait Duplex: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + Sync {}

impl<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + Sync> Duplex for S {}

/// What a broker read of its client: its packets whole, and how its connection ended, a last one cut
/// short before it perhaps.
pub(in crate::mqtt) struct PacketsRead {
    pub(in crate::mqtt) packets: Vec<Vec<u8>>,
    pub(in crate::mqtt) end: ReadEnd,
}

/// A broker's end of a link over TCP, in the clear or under TLS, which reads as its test asks and
/// ends its own side only as its test does.
pub(in crate::mqtt) struct Peer {
    socket: Box<dyn Duplex>,
    resetter: Resetter,
    held: Vec<u8>,
}

impl Peer {
    /// The next packet, whole.
    pub(in crate::mqtt) async fn next(&mut self) -> Vec<u8> {
        loop {
            if let Some(packet) = self.taken() {
                return packet;
            }

            assert_eq!(self.more().await, None, "a packet");
        }
    }

    // the first packet of what it holds, taken off it
    fn taken(&mut self) -> Option<Vec<u8>> {
        let packet = first_packet_of(&self.held)?.to_vec();

        self.held.drain(..packet.len());

        Some(packet)
    }

    // more bytes read within the patience; its connection's end where it comes first
    async fn more(&mut self) -> Option<ReadEnd> {
        let mut bytes = vec![0; 262_144];
        let read = crate::testing::patience(PATIENCE, self.socket.read(&mut bytes))
            .await
            .expect("bytes or an end");

        self.held
            .extend_from_slice(&bytes[..*read.as_ref().unwrap_or(&0)]);

        end_of(&read)
    }

    /// What it reads to its connection's end.
    pub(in crate::mqtt) async fn read_on(&mut self) -> PacketsRead {
        let mut packets = Vec::new();

        loop {
            if let Some(packet) = self.taken() {
                packets.push(packet);
            } else if let Some(end) = self.more().await {
                return PacketsRead { packets, end };
            }
        }
    }

    /// The DISCONNECT of 0x00 of its client's stop, then its end of writing.
    async fn disconnected(&mut self) {
        let read = self.read_on().await;

        assert_eq!(read.packets, vec![vec![0xE0, 0]], "its DISCONNECT alone");
        assert_eq!(read.end, ReadEnd::Fin, "its writing ended");
    }

    pub(in crate::mqtt) async fn write(&mut self, bytes: &[u8]) {
        self.socket.write_all(bytes).await.unwrap();
        self.socket.flush().await.unwrap();
    }

    async fn end(&mut self) {
        self.socket.shutdown().await.unwrap();
    }

    fn reset(self) {
        self.resetter.ready();
    }

    /// Its client's connection closed whole: what it writes meets a reset (RFC 9293 §3.6.1).
    async fn assert_closed(&mut self) {
        let started = Instant::now();

        self.socket.write_all(&pingresp()).await.ok();
        rest(QUIET).await;

        while started.elapsed() < LATE {
            let mut bytes = [0; 64];
            let is_refused = self.socket.write_all(&pingresp()).await.is_err();
            let read =
                crate::testing::patience(Duration::from_millis(20), self.socket.read(&mut bytes))
                    .await;

            if is_refused || matches!(read, Ok(Err(_))) {
                return;
            }

            rest(Duration::from_millis(20)).await;
        }

        panic!("its connection still open");
    }
}

/// An adapter linked to a `Peer`: over TCP, or under TLS where `is_tls`, its options set by `set`.
pub(in crate::mqtt) struct RawLink {
    pub(in crate::mqtt) adapter: MqttBrokerAdapter,
    pub(in crate::mqtt) heard: Arc<Heard>,
    pub(in crate::mqtt) peer: Peer,
}

impl RawLink {
    pub(in crate::mqtt) async fn up<F: FnOnce(&mut MqttBrokerAdapterOptions)>(
        is_tls: bool,
        set: F,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut options = MqttBrokerAdapterOptions::new(
            if is_tls {
                format!("mqtts://localhost:{port}")
            } else {
                format!("mqtt://127.0.0.1:{port}")
            },
            ID,
        );

        options.password = Some(PASSWORD.to_owned());

        if is_tls {
            options.tls = Some(TlsOptions {
                authorities: Some(tls::pki("root.pem").unwrap()),
                ..TlsOptions::default()
            });
        }

        set(&mut options);

        let adapter = adapter_of(&options);
        let heard = heard_of(&adapter);
        let starting = adapter.start(BrokerStart::default());
        let (socket, _) = crate::testing::patience(PATIENCE, listener.accept())
            .await
            .unwrap()
            .unwrap();
        let socket = Resettable::new(socket);
        let resetter = socket.resetter();
        let socket: Box<dyn Duplex> = if is_tls {
            let config = tls::pki_server_config(&tls::PkiServerOptions {
                requires_certificate: Some(false),
                ..tls::PkiServerOptions::default()
            })
            .unwrap();

            Box::new(
                tokio_rustls::TlsAcceptor::from(config)
                    .accept(socket)
                    .await
                    .unwrap(),
            )
        } else {
            Box::new(socket)
        };
        let mut peer = Peer {
            socket,
            resetter,
            held: Vec::new(),
        };

        assert_eq!(peer.next().await[0], 0x10, "a CONNECT");
        peer.write(&connack(&Connack::default())).await;
        crate::testing::patience(PATIENCE, starting)
            .await
            .unwrap()
            .unwrap();

        Self {
            adapter,
            heard,
            peer,
        }
    }

    /// Publications at most once of a MiB asked one after another, its peer reading nothing, until
    /// one is not taken: how many were, and that one, its write under way.
    async fn stall(&self) -> (usize, Publishing) {
        for index in 0..64 {
            let mut publishing = spawn(self.adapter.publish(mebibyte_of(index)));

            match crate::testing::patience(QUIET, &mut publishing).await {
                Ok(outcome) => assert_eq!(outcome.unwrap().unwrap(), BrokerPublished::Taken),
                Err(_) => return (usize::from(index), publishing),
            }
        }

        panic!("no write stalled");
    }

    /// Its stop asked, its DISCONNECT and its end of writing read.
    async fn stopped(&mut self) -> JoinHandle<()> {
        let stopping = spawn(self.adapter.stop());

        self.peer.disconnected().await;

        stopping
    }

    /// No down told, `LATE` past its stop's settle.
    async fn assert_no_down(&self) {
        assert_no_downs(core::slice::from_ref(&self.heard)).await;
    }
}

/// No down told to any of `heard`, `LATE` past the last one's stop's settle.
async fn assert_no_downs(heard: &[Arc<Heard>]) {
    rest(LATE).await;
    assert!(
        heard.iter().all(|heard| heard.downs().is_empty()),
        "no down for its own stop"
    );
}

/// What a stalled peer reads once it reads again: each of the `taken` publications whole, at most
/// one more, then `end`.
async fn assert_taken_read(peer: &mut Peer, (taken, end): (usize, ReadEnd)) {
    let read = peer.read_on().await;

    // no DISCONNECT among them
    assert_mebibytes(&read.packets, &(0..taken).collect::<Vec<_>>());
    assert!(
        read.packets.len() <= taken.saturating_add(1),
        "nothing written behind"
    );
    assert_eq!(read.end, end, "its connection's end");
}

const AT_MOST_ONCE: fn(&mut MqttBrokerAdapterOptions) = |options| {
    options.delivery = Some(BrokerDelivery::AtMostOnce);
};

/// The end of a connection closed at once, no `close_notify` under TLS.
const fn unclean(is_tls: bool) -> ReadEnd {
    if is_tls {
        ReadEnd::Unannounced
    } else {
        ReadEnd::Fin
    }
}

// a message of `QoS` 1 to its inbox
fn message_to_its_inbox(identifier: u16) -> Vec<u8> {
    publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        identifier: Some(identifier),
        payload: vec![7],
        ..Publish::default()
    })
}

#[tokio::test]
async fn holds_its_stop_over_mqtt_over_tcp_until_its_broker_s_end_what_it_wrote_and_its_disconnect_read_whole_though_its_broker_wrote_after_its_stop()
 {
    for is_tls in [false, true] {
        let mut link = RawLink::up(is_tls, AT_MOST_ONCE).await;

        for index in 0..8 {
            let asked = BrokerPublication::new(inbox(), Bytes::from(vec![index; 16_384]));

            assert_eq!(
                link.adapter.publish(asked).await.unwrap(),
                BrokerPublished::Taken
            );
        }

        let stopping = spawn(link.adapter.stop());

        rest(QUIET).await;
        link.peer.write(&pingresp()).await;
        rest(QUIET).await;
        assert!(!stopping.is_finished(), "its stop awaits its broker's end");

        let mut read = link.peer.read_on().await;

        assert_eq!(read.packets.pop(), Some(vec![0xE0, 0]), "its DISCONNECT");
        assert_eq!(
            read.packets
                .iter()
                .map(|packet| payload_of(packet).to_vec())
                .collect::<Vec<_>>(),
            (0..8).map(|index| vec![index; 16_384]).collect::<Vec<_>>(),
            "what it wrote, whole"
        );
        assert_eq!(read.end, ReadEnd::Fin, "its writing ended");
        rest(QUIET).await;
        assert!(!stopping.is_finished(), "its stop awaits its broker's end");
        link.peer.end().await;
        settled(stopping).await;
        link.assert_no_down().await;
    }
}

#[tokio::test]
async fn ends_its_stop_over_mqtt_over_tcp_five_seconds_after_its_disconnect_is_written_or_at_its_connect_timeout_its_broker_silent()
 {
    for (connect_timeout, bound) in [(30, 5), (1, 1)].map(|(connect_timeout, bound)| {
        (
            Duration::from_secs(connect_timeout),
            Duration::from_secs(bound),
        )
    }) {
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let mut link = RawLink::up(false, |options| {
            options.clock = Some(Arc::<SteppingClock>::clone(&clock));
            options.connect_timeout = Some(connect_timeout);
        })
        .await;
        let stopping = link.stopped().await;

        until(|| clock.dues().contains(&bound)).await;
        clock
            .advance(bound.saturating_sub(Duration::from_millis(1)))
            .await;
        rest(QUIET).await;
        assert!(!stopping.is_finished(), "its stop awaits its broker's end");
        clock.advance(Duration::from_millis(1)).await;
        settled(stopping).await;
        link.peer.assert_closed().await;
        link.assert_no_down().await;
    }
}

// RFC 8446 §6.1: rustls reads an end no close_notify announced as an error of its own
#[tokio::test]
async fn ends_its_writing_over_mqtt_over_tls_with_its_close_notify_at_its_stop() {
    let mut link = RawLink::up(true, |_| {}).await;
    let stopping = link.stopped().await;

    link.peer.end().await;
    settled(stopping).await;
}

// spec 15.24
#[tokio::test]
async fn settles_each_publication_at_most_once_left_unwritten_at_its_stop_by_what_comes_of_it_taken_as_it_is_written_and_failed_where_its_link_ends_first()
 {
    // * its broker reads on once its stop is asked, or never does; and small ones, many to what its
    // socket takes at once
    for (is_read, count, size) in [
        (true, 64, MEBIBYTE),
        (false, 64, MEBIBYTE),
        (false, 32_768, 1_024),
    ] {
        let mut link = RawLink::up(false, |options| {
            AT_MOST_ONCE(options);
            options.connect_timeout = Some(if is_read {
                Duration::from_secs(30)
            } else {
                Duration::from_millis(500)
            });
        })
        .await;
        let publishing: Vec<_> = (0..count)
            .map(|_| {
                let payload = Bytes::from(vec![7; size]);

                spawn(
                    link.adapter
                        .publish(BrokerPublication::new(inbox(), payload)),
                )
            })
            .collect();
        let stopping = spawn(link.adapter.stop());

        rest(QUIET).await;
        assert!(!stopping.is_finished(), "its DISCONNECT behind them");

        if is_read {
            let mut read = link.peer.read_on().await;

            assert_eq!(
                read.packets.pop(),
                Some(vec![0xE0, 0]),
                "its DISCONNECT last"
            );
            assert_eq!(read.packets.len(), count, "each written");
            assert_eq!(taken_of(publishing).await.len(), count, "each taken");
            link.peer.end().await;
            settled(stopping).await;
        } else {
            settled(stopping).await;

            let mut taken = 0_usize;

            for publishing in publishing {
                match crate::testing::patience(PATIENCE, publishing)
                    .await
                    .unwrap()
                    .unwrap()
                {
                    Ok(_) => taken = taken.saturating_add(1),
                    Err(error) => assert_eq!(message_of(&error), "the link of ada stopped"),
                }
            }

            assert!(taken < count, "the rest failed");

            let read = link.peer.read_on().await;

            // * none told failed was read whole, but the one its socket was writing
            assert!(
                (taken..=taken.saturating_add(1)).contains(&read.packets.len()),
                "{taken} taken, {} read",
                read.packets.len()
            );
            assert!(
                read.packets
                    .iter()
                    .all(|packet| payload_of(packet).len() == size),
                "no DISCONNECT"
            );
            assert_eq!(read.end, ReadEnd::Fin, "its connection's end");
        }

        link.assert_no_down().await;
    }
}

// spec 15.29
#[tokio::test]
async fn reads_on_behind_an_acknowledgement_its_broker_does_not_read() {
    let mut link = RawLink::up(false, AT_MOST_ONCE).await;
    let (_, unwritten) = link.stall().await;

    // * a message at least once settled as it comes, one of QoS 2 and its release, then its broker's
    // DISCONNECT, each its own read
    link.peer.write(&message_to_its_inbox(9)).await;
    until(|| !link.heard.messages().is_empty()).await;
    link.heard.messages()[0].settle();
    link.peer
        .write(&[&[0x34, 15, 0, 10], b"bead/i/ada".as_slice(), &[0, 7, 0]].concat())
        .await;
    rest(QUIET).await;
    link.peer.write(&[0x62, 2, 0, 7]).await;
    rest(QUIET).await;
    link.peer.write(&[0xE0, 1, 0x8E]).await;
    until(|| !link.heard.downs().is_empty()).await;
    assert_eq!(link.heard.downs(), vec![down(true)], "taken over");
    assert_eq!(link.heard.messages().len(), 1, "its message alone");
    assert!(failure_of(unwritten).await.contains("was taken over"));
}

// over TCP and under TLS, a publication's write under way, its DISCONNECT asked behind it
#[tokio::test]
async fn ends_its_connection_over_mqtt_over_tcp_at_its_connect_timeout_where_its_disconnect_is_still_unwritten_or_at_once_where_its_link_is_lost_first()
 {
    let timeout = Duration::from_secs(1);
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let mut link = RawLink::up(false, |options| {
        AT_MOST_ONCE(options);
        options.clock = Some(Arc::<SteppingClock>::clone(&clock));
        options.connect_timeout = Some(timeout);
    })
    .await;
    let (taken, unwritten) = link.stall().await;
    let stopping = spawn(link.adapter.stop());

    until(|| clock.dues().contains(&timeout)).await;
    clock.advance(Duration::from_millis(999)).await;
    rest(QUIET).await;
    assert!(!stopping.is_finished(), "its stop awaits its DISCONNECT");
    clock.advance(Duration::from_millis(1)).await;
    settled(stopping).await;
    assert_eq!(failure_of(unwritten).await, "the link of ada stopped");

    // * closed, never reset: what it took still reaches a broker that reads again
    assert_taken_read(&mut link.peer, (taken, ReadEnd::Fin)).await;

    let mut heard = vec![link.heard];

    for is_tls in [false, true] {
        for loss in [
            None,
            Some(vec![0, 0]),
            Some(puback(1, 1)),
            Some(vec![0xE0, 1, 0x8E]),
            Some(message_to_its_inbox(9)),
        ] {
            let mut link = RawLink::up(is_tls, AT_MOST_ONCE).await;
            let (taken, unwritten) = link.stall().await;
            let stopping = spawn(link.adapter.stop());

            rest(QUIET).await;
            assert!(!stopping.is_finished(), "its DISCONNECT unwritten");

            let is_message = loss.as_ref().is_some_and(|loss| loss[0] == 0x32);

            if let Some(loss) = &loss {
                link.peer.write(loss).await;
            }

            if is_message {
                rest(QUIET).await;
                assert!(!stopping.is_finished(), "a message ends no stop");
                assert!(link.heard.messages().is_empty(), "nor is it handed on");
            }

            let is_ended = is_message || loss.is_none();

            if is_ended {
                link.peer.end().await;
            }

            settled(stopping).await;

            // * no down told, so what is left fails by its stop, never by a loss
            assert_eq!(failure_of(unwritten).await, "the link of ada stopped");
            assert_taken_read(&mut link.peer, (taken, unclean(is_tls))).await;

            if !is_ended {
                link.peer.assert_closed().await;
            }

            heard.push(link.heard);
        }
    }

    assert_no_downs(&heard).await;
}

#[tokio::test]
async fn drops_what_it_reads_over_mqtt_over_tcp_once_its_stop_ended_its_writing_a_packet_it_cannot_read_and_a_publication_at_least_once_among_it()
 {
    // a PUBLISH of a Topic Alias, its topic empty (MQTT 5.0 §3.3.2.3.4)
    let aliased = vec![0x30, 7, 0, 0, 3, 0x23, 0, 1, 7];

    let mut heard = Vec::new();

    for packet in unreadable_packets().into_iter().chain([aliased]) {
        let mut link = RawLink::up(false, |options| {
            options.maximum_packet_size = Some(1_024);
        })
        .await;
        let stopping = link.stopped().await;

        link.peer.write(&packet).await;
        rest(QUIET).await;
        assert!(!stopping.is_finished(), "{packet:02x?}: ends nothing");
        link.peer.end().await;
        settled(stopping).await;
        assert!(link.heard.messages().is_empty(), "nothing handed on");
        heard.push(link.heard);
    }

    let mut link = RawLink::up(false, |_| {}).await;
    let stopping = link.stopped().await;
    let kibibyte = publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        payload: vec![7; 1_024],
        ..Publish::default()
    });

    link.peer.write(&message_to_its_inbox(9)).await;
    link.peer.write(&kibibyte.repeat(1_024)).await;
    link.peer.end().await;
    settled(stopping).await;
    assert!(link.heard.messages().is_empty(), "nothing handed on");

    let read = link.peer.read_on().await;

    assert!(read.packets.is_empty(), "no PUBACK");
    heard.push(link.heard);
    assert_no_downs(&heard).await;
}

#[tokio::test]
async fn sends_no_pingreq_and_waits_on_past_its_keep_alive_over_mqtt_over_tcp_once_its_stop_asked_its_disconnect()
 {
    let mut link = RawLink::up(false, |options| {
        options.keep_alive = Some(Duration::from_secs(1));
    })
    .await;
    let stopping = link.stopped().await;

    // * a PINGREQ due at 1 s, its PINGRESP at 1.5 s
    rest(Duration::from_secs(3)).await;
    assert!(!stopping.is_finished(), "its stop awaits its broker's end");
    link.peer.end().await;
    settled(stopping).await;
    link.assert_no_down().await;
}

// the row of docs/support.md on what a broker reads of a link lost: its peer sends nothing behind
#[tokio::test]
async fn loses_its_link_at_once_at_its_broker_s_end_over_mqtt_a_write_its_broker_does_not_read_under_way()
 {
    for is_tls in [false, true] {
        let mut link = RawLink::up(is_tls, |options| {
            AT_MOST_ONCE(options);
            options.keep_alive = Some(Duration::from_secs(60));
        })
        .await;
        let (taken, unwritten) = link.stall().await;
        let started = Instant::now();

        link.peer.end().await;
        until(|| !link.heard.downs().is_empty()).await;
        assert!(started.elapsed() < LATE, "told at once");
        assert!(
            failure_of(unwritten).await.contains("went down"),
            "failed with its link"
        );
        assert_taken_read(&mut link.peer, (taken, unclean(is_tls))).await;
        rest(LATE).await;
        assert_eq!(link.heard.downs(), vec![down(false)], "one down");
    }

    websocket::loses_its_link_at_its_broker_s_end().await;
}

/// What ends a link, sent by its peer: its end, a reset, or, its connection left open, a packet of a
/// first byte its client does not read or its DISCONNECT of 0x8E.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Loss {
    End,
    Reset,
    Unreadable,
    TakenOver,
}

impl Loss {
    const ALL: [Self; 4] = [Self::End, Self::Reset, Self::Unreadable, Self::TakenOver];

    /// The peer, kept open but where it reset.
    async fn of(self, mut peer: Peer) -> Option<Peer> {
        match self {
            Self::End => peer.end().await,
            Self::Unreadable => peer.write(&[0x36]).await,
            Self::TakenOver => peer.write(&disconnect(0x8E)).await,
            Self::Reset => {
                peer.reset();

                return None;
            }
        }

        Some(peer)
    }
}

#[tokio::test]
async fn ends_its_mqtt_stop_at_once_where_its_link_is_lost_while_it_waits_for_a_message_to_be_settled()
 {
    for loss in Loss::ALL {
        let RawLink {
            adapter,
            heard,
            mut peer,
        } = RawLink::up(false, |_| {}).await;

        peer.write(&message_to_its_inbox(9)).await;
        until(|| adapter.unsettled() == 1).await;

        let stopping = spawn(adapter.stop());

        rest(QUIET).await;
        assert!(!stopping.is_finished(), "{loss:?}: its settle awaited");

        let _peer = loss.of(peer).await;

        settled(stopping).await;
        assert_eq!(adapter.unsettled(), 0, "{loss:?}: none once its link ended");
        rest(LATE).await;
        assert!(heard.downs().is_empty(), "{loss:?}: no down for its stop");
    }

    websocket::stops_at_its_broker_s_close().await;
}

#[tokio::test]
async fn ends_its_mqtt_stop_at_once_where_its_link_is_lost_while_it_waits_for_a_puback_what_it_awaited_failing_with_that_loss()
 {
    for loss in Loss::ALL {
        let RawLink {
            adapter,
            heard,
            mut peer,
        } = RawLink::up(false, |_| {}).await;
        let publishing = spawn(adapter.publish(publication(inbox(), &[1])));

        assert_eq!(peer.next().await[0], 0x32, "a PUBLISH of QoS 1");

        let stopping = spawn(adapter.stop());

        rest(QUIET).await;
        assert!(!stopping.is_finished(), "{loss:?}: its PUBACK awaited");

        let _peer = loss.of(peer).await;

        settled(stopping).await;

        let said = if loss == Loss::TakenOver {
            "the link of ada was taken over"
        } else {
            "the link of ada went down: "
        };
        let failed = failure_of(publishing).await;

        assert!(failed.starts_with(said), "{loss:?}: {failed}");
        assert_eq!(heard.downs(), [down(loss == Loss::TakenOver)], "{loss:?}");
    }
}

#[tokio::test]
async fn settles_a_stop_of_its_mqtt_link_asked_again_with_the_one_under_way_its_start_refused_meanwhile()
 {
    // * its DISCONNECT unwritten
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let link = RawLink::up(false, |options| {
        AT_MOST_ONCE(options);
        options.clock = Some(Arc::<SteppingClock>::clone(&clock));
        options.connect_timeout = Some(Duration::from_secs(1));
    })
    .await;
    let (_, _unwritten) = link.stall().await;
    let stopping = spawn(link.adapter.stop());

    until(|| clock.dues().contains(&Duration::from_secs(1))).await;
    clock.advance(Duration::from_millis(500)).await;

    let again = spawn(link.adapter.stop());

    refuses_a_start(&link.adapter).await;
    clock.advance(Duration::from_millis(499)).await;
    rest(QUIET).await;
    assert!(
        !stopping.is_finished() && !again.is_finished(),
        "both await its DISCONNECT"
    );
    clock.advance(Duration::from_millis(1)).await;
    settled(stopping).await;
    settled(again).await;
    link.assert_no_down().await;

    // * its DISCONNECT written, over TCP then over a WebSocket
    let script = MqttScript::new(&MqttScriptOptions {
        is_half_open: Some(true),
        ..MqttScriptOptions::default()
    })
    .await
    .unwrap();
    let mut options = options_of(&script);

    AT_MOST_ONCE(&mut options);

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let stopping = spawn(adapter.stop());

    assert!(link.closed(PATIENCE).await, "its writing ended");
    assert_eq!(link.kinds(), vec![Kind::Connect, Kind::Disconnect]);

    let again = spawn(adapter.stop());

    refuses_a_start(&adapter).await;
    rest(QUIET).await;
    assert!(
        !stopping.is_finished() && !again.is_finished(),
        "both await its broker's end"
    );
    link.end();
    settled(stopping).await;
    settled(again).await;

    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let stopping = spawn(adapter.stop());

    assert!(link.closed(PATIENCE).await, "its writing ended");
    link.end();
    settled(stopping).await;
    rest(LATE).await;
    assert!(heard.downs().is_empty(), "no down for its own stops");

    websocket::settles_a_stop_asked_again().await;
}

/// A listener that settles each message it hears, `wait` later where given, and notes by its first
/// byte each heard and each settled.
struct SettledAfter {
    wait: Option<Duration>,
    heard: Mutex<Vec<u8>>,
    settled: Arc<Mutex<Vec<u8>>>,
}

impl SettledAfter {
    fn of(adapter: &MqttBrokerAdapter, wait: Option<Duration>) -> Arc<Self> {
        let listener = Arc::new(Self {
            wait,
            heard: Mutex::default(),
            settled: Arc::default(),
        });

        adapter.listen(Arc::<Self>::clone(&listener));

        listener
    }

    fn heard(&self) -> Vec<u8> {
        self.heard.lock().unwrap().clone()
    }

    fn settled(&self) -> Vec<u8> {
        self.settled.lock().unwrap().clone()
    }
}

impl BrokerListener for SettledAfter {
    fn on_message(&self, message: &BrokerMessage) {
        let first = message.payload()[0];

        self.heard.lock().unwrap().push(first);

        let Some(wait) = self.wait else {
            message.settle();
            self.settled.lock().unwrap().push(first);

            return;
        };
        let message = message.clone();
        let settled = Arc::clone(&self.settled);

        drop(spawn(async move {
            rest(wait).await;
            message.settle();
            settled.lock().unwrap().push(first);
        }));
    }
}

async fn inbox_held(adapter: &MqttBrokerAdapter, link: &ScriptedLink) {
    let subscribing = spawn(adapter.subscribe(&inbox(), BrokerSubscription::default()));

    suback_of(link, 1).await;
    crate::testing::patience(PATIENCE, subscribing)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

// [MQTT-4.3.2-4], [MQTT-4.5.0-2]
#[tokio::test]
async fn acknowledges_each_mqtt_publication_it_handed_on_as_it_stops_before_its_disconnect_goes() {
    for (is_message_first, wait) in [
        (true, None),
        (true, Some(Duration::ZERO)),
        (false, Some(Duration::ZERO)),
    ] {
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let listener = SettledAfter::of(&adapter, wait);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

        inbox_held(&adapter, &link).await;

        let stopping = spawn(adapter.stop());
        let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();
        let message = message_to_its_inbox(9);
        let unsubacked = unsuback(unsubscribe.identifier(), 0);

        link.send(if is_message_first {
            [message, unsubacked].concat()
        } else {
            [unsubacked, message].concat()
        });
        settled(stopping).await;
        assert!(link.closed(PATIENCE).await, "its connection's end");

        let heard = listener.heard().len();
        let mut expected = vec![Kind::Connect, Kind::Subscribe, Kind::Unsubscribe];

        expected.extend((0..heard).map(|_| Kind::Puback));
        expected.push(Kind::Disconnect);
        assert_eq!(
            link.kinds(),
            expected,
            "each PUBACK before its DISCONNECT, nothing after"
        );
        assert!(heard <= 1, "heard once at most");
        assert!(heard == 1 || !is_message_first, "read ahead, handed on");
        assert_eq!(adapter.unsettled(), 0, "none unsettled");
    }
}

#[tokio::test]
async fn acknowledges_each_mqtt_publication_it_heard_before_its_disconnect_where_its_broker_keeps_sending_during_its_stop()
 {
    let timeout = Duration::from_millis(500);
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let script = script().await;
    let mut options = options_of(&script);

    options.clock = Some(Arc::<SteppingClock>::clone(&clock));
    options.connect_timeout = Some(timeout);

    let adapter = adapter_of(&options);
    let listener = SettledAfter::of(&adapter, Some(Duration::from_millis(50)));
    let link = Arc::new(link_up((&adapter, &script), (&Connack::default(), None)).await);

    inbox_held(&adapter, &link).await;

    // * each of a payload and an identifier of its own, the first the one its UNSUBACK follows
    let numbered = |number: u8| {
        publish(&Publish {
            topic: "bead/i/ada".to_owned(),
            identifier: Some(u16::from(number)),
            payload: vec![number],
            ..Publish::default()
        })
    };
    let stopping = spawn(adapter.stop());
    let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    link.send([numbered(1), unsuback(unsubscribe.identifier(), 0)].concat());

    let flowing = Arc::clone(&link);
    let flow = spawn(async move {
        for number in 2..=200 {
            rest(Duration::from_millis(10)).await;
            flowing.send(numbered(number));
        }
    });

    rest(timeout).await;

    // * settled before its DISCONNECT is asked, whichever comes first: its bound, or none unsettled
    let settled_by_then = listener.settled();

    clock.advance(timeout).await;
    link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap();
    settled(stopping).await;
    flow.abort();
    assert!(link.closed(PATIENCE).await, "its connection's end");

    let acknowledged: Vec<u16> = link
        .of(Kind::Puback)
        .iter()
        .map(Scripted::identifier)
        .collect();
    let heard = listener.heard();

    assert_eq!(
        link.kinds().last(),
        Some(&Kind::Disconnect),
        "no PUBACK behind its DISCONNECT"
    );
    assert_eq!(acknowledged.first(), Some(&1), "the one read ahead");
    assert!(
        acknowledged
            .iter()
            .all(|identifier| heard.iter().any(|held| u16::from(*held) == *identifier)),
        "each PUBACK a message heard: {acknowledged:?} of {heard:?}"
    );
    assert!(
        settled_by_then
            .iter()
            .all(|settled| acknowledged.contains(&u16::from(*settled))),
        "each settled by then acknowledged: {settled_by_then:?}, {acknowledged:?}"
    );
}

// Rust's own: every end that is no stop leaves what it wrote to its broker, which sends nothing
// behind it
#[tokio::test]
async fn leaves_what_it_took_to_its_broker_where_its_link_over_mqtt_over_tcp_is_lost() {
    for loss in [None, Some(Loss::Unreadable), Some(Loss::End)] {
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let RawLink {
            adapter,
            heard,
            mut peer,
        } = RawLink::up(false, |options| {
            AT_MOST_ONCE(options);
            options.clock = Some(Arc::<SteppingClock>::clone(&clock));
            options.keep_alive = Some(Duration::from_secs(2));
        })
        .await;

        // ! its PINGREQ read before it publishes: behind packets no one reads, the platform's
        // buffers may leave it unwritten
        if loss.is_none() {
            until(|| clock.dues().contains(&Duration::from_secs(2))).await;
            clock.advance(Duration::from_secs(2)).await;
            assert_eq!(peer.next().await, vec![0xC0, 0], "its PINGREQ");
            until(|| clock.dues().contains(&Duration::from_secs(1))).await;
        }

        for index in 0..8 {
            let asked = BrokerPublication::new(inbox(), Bytes::from(vec![index; 8_192]));

            assert_eq!(
                adapter.publish(asked).await.unwrap(),
                BrokerPublished::Taken
            );
        }

        if let Some(loss) = loss {
            peer = loss.of(peer).await.unwrap();
        } else {
            // * half its Keep Alive with no PINGRESP
            clock.advance(Duration::from_secs(1)).await;
        }

        until(|| !heard.downs().is_empty()).await;
        assert_eq!(heard.downs(), vec![down(false)], "{loss:?}: its link lost");

        let read = peer.read_on().await;

        assert_eq!(
            read.packets
                .iter()
                .map(|packet| payload_of(packet)[0])
                .collect::<Vec<_>>(),
            (0..8).collect::<Vec<_>>(),
            "{loss:?}: each it took read"
        );
        assert_eq!(read.end, ReadEnd::Fin, "{loss:?}: its end, no reset");
    }
}

// Rust's own: no connection held behind a write its broker does not read
#[tokio::test]
async fn lets_its_connection_go_over_mqtt_over_tcp_where_its_link_ends_behind_a_write_its_broker_does_not_read()
 {
    // Windows takes a write of 32 MiB whole in the clear
    let secured: &[bool] = if cfg!(windows) {
        &[true]
    } else {
        &[false, true]
    };

    for &is_tls in secured {
        for is_stopped in [false, true] {
            let mut link = RawLink::up(is_tls, |options| {
                if is_stopped {
                    AT_MOST_ONCE(options);
                }
            })
            .await;
            let signal = CancellationToken::new();
            let mut asked = BrokerPublication::new(inbox(), Bytes::from(vec![1; 32 * MEBIBYTE]));

            asked.signal = Some(signal.clone());

            let publishing = spawn(link.adapter.publish(asked));

            rest(QUIET).await;
            assert!(!publishing.is_finished(), "its write under way");

            if is_stopped {
                let stopping = spawn(link.adapter.stop());

                rest(QUIET).await;
                assert!(!stopping.is_finished(), "its DISCONNECT unwritten");
                link.peer.end().await;
                settled(stopping).await;
            } else {
                signal.cancel();
                until(|| !link.heard.downs().is_empty()).await;
                assert_eq!(link.heard.downs(), vec![down(false)], "its link retired");
            }

            failure_of(publishing).await;
            rest(Duration::from_secs(1)).await;

            let read = link.peer.read_on().await;

            assert!(read.packets.is_empty(), "its packet never whole");
            assert_eq!(read.end, unclean(is_tls), "its connection ended");
        }
    }
}

// spec 15.24: its stop took effect as it was asked, whoever waits for it
#[tokio::test]
async fn sends_its_disconnect_over_mqtt_where_its_stop_is_asked_and_every_handle_on_its_adapter_is_dropped()
 {
    let RawLink {
        adapter, mut peer, ..
    } = RawLink::up(false, |_| {}).await;

    drop(adapter.stop());
    drop(adapter);

    peer.disconnected().await;
    // * its owner holds its connection until its broker's end, as for a stop awaited
    peer.end().await;
}

// ! a process started as a socket is duplicated can inherit the duplicate, which holds the connection
// open until that process exits
#[cfg(windows)]
#[tokio::test]
#[expect(
    clippy::disallowed_methods,
    reason = "processes started beside the test's own thread, as its links open"
)]
async fn ends_its_connection_over_mqtt_whatever_process_is_started_as_it_opens() {
    let is_over = CancellationToken::new();
    // ! 2,000 processes in all, each waited for, and none once its links are over, one that panics or
    // hangs included: with no bound they exhaust the machine
    let starting: Vec<_> = (0..8)
        .map(|_| {
            let is_over = is_over.clone();

            std::thread::spawn(move || {
                for _ in 0..250 {
                    if is_over.is_cancelled() {
                        return;
                    }

                    std::process::Command::new("cmd")
                        .args(["/c", "exit"])
                        .output()
                        .unwrap();
                }
            })
        })
        .collect();
    let links = spawn(async {
        let mut ends = Vec::new();

        for _ in 0..200 {
            let mut link = RawLink::up(false, |_| {}).await;

            link.peer.write(&[0, 0]).await;
            ends.push(link.peer.read_on().await.end);
        }

        ends
    });
    let ends = crate::testing::patience(Duration::from_secs(30), links).await;

    is_over.cancel();

    for thread in starting {
        thread.join().unwrap();
    }

    assert_eq!(ends.unwrap().unwrap(), vec![ReadEnd::Fin; 200]);
}

// how a broker ends the link that asked it a name it refuses, and what its refusal says
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RefusingEnd {
    Suback,
    Disconnect,
    Both,
}

impl RefusingEnd {
    fn refuses(self, identifier: u16) -> Vec<u8> {
        let mut bytes = Vec::new();

        if self != Self::Disconnect {
            bytes.extend(suback(identifier, 0x87));
        }

        if self != Self::Suback {
            bytes.extend(disconnect(0x87));
        }

        bytes
    }
}

const REFUSING_ENDS: [(RefusingEnd, &str); 3] = [
    (RefusingEnd::Suback, "0x87"),
    (RefusingEnd::Disconnect, "DISCONNECT 0x87, Not authorized"),
    (RefusingEnd::Both, "0x87"),
];

// a broker over a script that serves each link, but refuses `admin` the next times it is asked, once
// it read every name of its participant's, in their order, ending that link by its SUBACK then its FIN, by a DISCONNECT in
// its SUBACK's place, or by both in one write
struct Refusing {
    script: Arc<MqttScript>,
    links: Arc<Mutex<Vec<Arc<ScriptedLink>>>>,
    refusals: Arc<AtomicUsize>,
    asked: Arc<AtomicUsize>,
    serving: JoinHandle<()>,
}

impl Refusing {
    async fn of(end: RefusingEnd, refusals: usize) -> Self {
        Self::reading((end, 2), refusals).await
    }

    // one whose participant asks `count` names
    async fn reading((end, count): (RefusingEnd, usize), refusals: usize) -> Self {
        let script = Arc::new(script().await);
        let links: Arc<Mutex<Vec<Arc<ScriptedLink>>>> = Arc::default();
        let refusals = Arc::new(AtomicUsize::new(refusals));
        let asked = Arc::new(AtomicUsize::new(0));
        let (linking, kept) = (Arc::clone(&script), Arc::clone(&links));
        let counts = (Arc::clone(&refusals), Arc::clone(&asked));
        let serving = spawn(async move {
            while let Ok(link) = linking.link(Duration::from_secs(20)).await {
                let link = Arc::new(link);

                kept.lock().unwrap().push(Arc::clone(&link));
                drop(spawn(Self::served((link, count), (end, counts.clone()))));
            }
        });

        Self {
            script,
            links,
            refusals,
            asked,
            serving,
        }
    }

    async fn served(
        (link, count): (Arc<ScriptedLink>, usize),
        (end, (refusals, asked)): (RefusingEnd, (Arc<AtomicUsize>, Arc<AtomicUsize>)),
    ) {
        let mut names = Vec::new();

        link.send(connack(&Connack::default()));

        while !link.is_closed() {
            let Ok(packet) = link.next(None, PATIENCE).await else {
                continue;
            };

            if packet.kind() == Kind::Unsubscribe {
                link.send(unsuback(packet.identifier(), 0));
            }

            if packet.kind() != Kind::Subscribe {
                continue;
            }

            let is_name = packet.filters()[0].starts_with("bead/s/");

            if !is_name || refusals.load(Ordering::SeqCst) == 0 {
                link.send(suback(packet.identifier(), 1));

                continue;
            }

            names.push(packet);
            asked.store(names.len(), Ordering::SeqCst);

            if names.len() < count {
                continue;
            }

            refusals.fetch_sub(1, Ordering::SeqCst);

            for name in &names {
                if name.filters() == ["bead/s/admin"] {
                    link.send(end.refuses(name.identifier()));
                    link.end();

                    return;
                }

                link.send(suback(name.identifier(), 1));
            }
        }
    }

    fn participant(&self) -> BrokerParticipant {
        relinking_over(&options_of(&self.script))
    }

    fn count(&self) -> usize {
        self.links.lock().unwrap().len()
    }

    fn dispose(&self) {
        self.serving.abort();
        self.script.dispose();
    }
}

// a participant over an adapter of `options`, which links again 50 ms after an attempt that failed
fn relinking_over(options: &MqttBrokerAdapterOptions) -> BrokerParticipant {
    BrokerParticipant::new(
        Arc::new(adapter_of(options)),
        &BrokerParticipantOptions {
            heartbeat: Some(NEVER),
            reconnect: Some(crate::transport::TransportClientReconnectOptions {
                delay: Some(crate::transport::TransportClientReconnectDelay::Fixed(
                    Duration::from_millis(50),
                )),
                ..crate::transport::TransportClientReconnectOptions::default()
            }),
            ..BrokerParticipantOptions::default()
        },
    )
    .unwrap()
}

async fn until_so<F: Fn() -> bool>(holds: F) {
    let started = Instant::now();

    while !holds() && started.elapsed() < PATIENCE {
        rest(Duration::from_millis(5)).await;
    }
}

fn reports_of(told: &Mutex<Vec<String>>) -> Vec<String> {
    told.lock()
        .unwrap()
        .iter()
        .filter(|told| told.starts_with("report"))
        .cloned()
        .collect()
}

// spec 15.21, 15.27
#[tokio::test]
async fn fails_a_start_whose_name_its_mqtt_broker_refuses_as_it_ends_the_link_by_a_suback_of_0x87_a_disconnect_of_0x87_or_both_at_once_and_links_again_without_it()
 {
    for (end, said) in REFUSING_ENDS {
        for is_refused_first in [false, true] {
            let what = format!("{end:?}, asked first: {is_refused_first}");
            let refusing = Refusing::of(end, 1).await;
            let participant = refusing.participant();
            let told = told_by(&participant);
            let names = if is_refused_first {
                ["admin", "interop"]
            } else {
                ["interop", "admin"]
            };
            let servers = names.map(|name| {
                participant
                    .server(&BrokerTransportServerOptions::new([name]))
                    .unwrap()
            });

            participant.start().await.unwrap();

            let [first, second] = &servers;
            let first = first.start();

            until_so(|| refusing.asked.load(Ordering::SeqCst) == 1).await;

            let outcomes: [_; 2] = tokio::join!(first, second.start()).into();

            // * a DISCONNECT names no subscription: alone, it refuses each one it leaves unanswered
            let is_each_refused = is_refused_first && end == RefusingEnd::Disconnect;
            let refusal_of_one = |name: &str| {
                format!(
                    "the broker of ada refused one of the 2 subscriptions it left unanswered, bead/s/{name} among them: {said}"
                )
            };
            let refused = Some(if is_each_refused {
                refusal_of_one("admin")
            } else {
                format!("the broker of ada refused the subscription to bead/s/admin: {said}")
            });
            let permitted = is_each_refused.then(|| refusal_of_one("interop"));

            assert_eq!(
                outcomes.map(|outcome| outcome.err().map(|error| error.to_string())),
                if is_refused_first {
                    [refused, permitted]
                } else {
                    [permitted, refused]
                },
                "{what}"
            );
            until_so(|| refusing.count() == 2 && participant.is_linked()).await;
            assert_eq!(
                (refusing.count(), participant.is_linked()),
                (2, true),
                "{what}"
            );
            assert_eq!(reports_of(&told), Vec::<String>::new(), "{what}");
            assert_eq!(
                participant.names().len(),
                usize::from(!is_each_refused),
                "{what}"
            );
            participant.stop().await;
            refusing.dispose();
        }
    }
}

// spec 15.21, 15.27
#[tokio::test]
async fn asks_again_at_each_link_a_name_its_mqtt_broker_refuses_a_started_server_as_it_ends_the_link_by_a_suback_of_0x87_a_disconnect_of_0x87_or_both_at_once_and_serves_it_once_granted()
 {
    for (end, said) in REFUSING_ENDS {
        let refusing = Refusing::of(end, 0).await;
        let participant = refusing.participant();
        let told = told_by(&participant);
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop", "admin"]))
            .unwrap();

        server.start().await.unwrap();
        refusing.refusals.store(2, Ordering::SeqCst);
        refusing.links.lock().unwrap()[0].cut();
        until_so(|| {
            participant.names().len() == 2 && refusing.count() == 4 && participant.is_linked()
        })
        .await;

        let refusal = format!(
            "report the name admin is not served: the broker of ada refused the subscription to bead/s/admin: {said}"
        );

        assert_eq!(
            (refusing.count(), participant.is_linked()),
            (4, true),
            "{end:?}"
        );
        assert_eq!(reports_of(&told), [refusal.clone(), refusal], "{end:?}");
        participant.stop().await;
        refusing.dispose();
    }
}

// spec 15.21, 15.27
#[tokio::test]
async fn reports_once_on_each_server_a_disconnect_of_0x87_that_leaves_several_of_its_names_unanswered_naming_how_many()
 {
    let refusing = Refusing::reading((RefusingEnd::Disconnect, 4), 0).await;
    let participant = refusing.participant();
    let told = told_by(&participant);

    let servers = [&["admin", "interop", "echo"][..], &["other"]].map(|names| {
        participant
            .server(&BrokerTransportServerOptions::new(names.iter().copied()))
            .unwrap()
    });

    for server in &servers {
        server.start().await.unwrap();
    }

    refusing.refusals.store(2, Ordering::SeqCst);
    refusing.links.lock().unwrap()[0].cut();
    until_so(|| participant.names().len() == 4 && refusing.count() == 4 && participant.is_linked())
        .await;

    let is_refusal_of = |report: &str, name: &str| {
        report
            == format!(
                "report the name {name} is not served: the broker of ada refused one of the 4 subscriptions it left unanswered, bead/s/{name} among them: DISCONNECT 0x87, Not authorized"
            )
    };
    let reports = reports_of(&told);
    let others = reports
        .iter()
        .filter(|report| is_refusal_of(report, "other"))
        .count();
    // * by whichever of its names it hears refused first
    let of_first = reports
        .iter()
        .filter(|report| {
            ["admin", "interop", "echo"]
                .iter()
                .any(|name| is_refusal_of(report, name))
        })
        .count();

    assert_eq!(
        (others, of_first, reports.len()),
        (2, 2, 4),
        "one a link: {reports:?}"
    );
    participant.stop().await;
    refusing.dispose();
}

// spec 15.21, 15.27
#[tokio::test]
async fn refuses_no_name_by_a_disconnect_of_0x87_that_may_refuse_a_publication_unanswered_refused_just_before_by_its_puback_or_of_qos_0_and_serves_each_at_its_next_link()
 {
    for (is_acknowledged, delivery) in [
        (false, BrokerDelivery::AtLeastOnce),
        (true, BrokerDelivery::AtLeastOnce),
        (false, BrokerDelivery::AtMostOnce),
    ] {
        let what = format!("acknowledged: {is_acknowledged}, {delivery:?}");
        let script = script().await;
        let mut options = options_of(&script);

        options.delivery = Some(delivery);

        let participant = relinking_over(&options);
        let told = told_by(&participant);
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop"]))
            .unwrap();
        let linking = spawn(participant.start());
        let first = script.link(PATIENCE).await.unwrap();

        first.send(connack(&Connack::default()));
        suback_of(&first, 1).await;
        crate::testing::patience(PATIENCE, linking)
            .await
            .unwrap()
            .unwrap()
            .unwrap();

        // * an OPEN to a name it may not reach, ahead of its own name's SUBSCRIBE
        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .unwrap();
        let connecting =
            spawn(client.connect(&BrokerTransportClientConnectOptions::new("forbidden")));
        let publish = first.next(Some(Kind::Publish), PATIENCE).await.unwrap();
        let starting = spawn(server.start());

        first.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

        let mut bytes = Vec::new();

        if is_acknowledged {
            bytes.extend(puback_bytes(0x40, (publish.identifier(), 0x87)));
        }

        bytes.extend(disconnect(0x87));
        first.send(bytes);
        first.end();
        crate::testing::patience(PATIENCE, starting)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        crate::testing::patience(PATIENCE, connecting)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();

        let second = script.link(PATIENCE).await.unwrap();

        second.send(connack(&Connack::default()));
        suback_of(&second, 1).await;
        suback_of(&second, 1).await;
        until_so(|| participant.is_linked()).await;
        assert!(participant.is_linked(), "{what}");
        assert_eq!(participant.names().len(), 1, "{what}");
        assert_eq!(reports_of(&told), Vec::<String>::new(), "{what}");
        second.cut();
        participant.dispose().await;
        script.dispose();
    }
}

// spec 15.21, 15.27
#[tokio::test]
async fn refuses_a_name_by_a_disconnect_of_0x87_whatever_its_participant_published_behind_its_subscribe()
 {
    for delivery in [BrokerDelivery::AtLeastOnce, BrokerDelivery::AtMostOnce] {
        let script = script().await;
        let mut options = options_of(&script);

        options.delivery = Some(delivery);

        let participant = relinking_over(&options);
        let server = participant
            .server(&BrokerTransportServerOptions::new(["admin"]))
            .unwrap();
        let starting = spawn(server.start());
        let first = script.link(PATIENCE).await.unwrap();

        first.send(connack(&Connack::default()));
        suback_of(&first, 1).await;
        first.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .unwrap();
        let connecting =
            spawn(client.connect(&BrokerTransportClientConnectOptions::new("elsewhere")));

        first.next(Some(Kind::Publish), PATIENCE).await.unwrap();
        first.send(disconnect(0x87));
        first.end();

        let refused = crate::testing::patience(PATIENCE, starting)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();

        assert_eq!(
            refused.to_string(),
            "the broker of ada refused the subscription to bead/s/admin: DISCONNECT 0x87, Not authorized",
            "{delivery:?}"
        );
        crate::testing::patience(PATIENCE, connecting)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();

        let second = script.link(PATIENCE).await.unwrap();

        second.send(connack(&Connack::default()));
        suback_of(&second, 1).await;
        until_so(|| participant.is_linked()).await;
        assert!(participant.names().is_empty(), "{delivery:?}");
        second.cut();
        participant.dispose().await;
        script.dispose();
    }
}

struct Throwing;

impl BrokerListener for Throwing {
    fn on_down(&self, _down: BrokerDown) {
        panic!("a listener that throws");
    }
}

// spec 15.21, 15.26
#[tokio::test]
async fn links_again_after_a_disconnect_of_0x87_its_broker_writes_with_its_connack_counted_by_no_maximum_attempts_its_inbox_not_asked_there()
 {
    let script = script().await;
    let participant = BrokerParticipant::new(
        Arc::new(adapter_of(&options_of(&script))),
        &BrokerParticipantOptions {
            reconnect: Some(crate::transport::TransportClientReconnectOptions {
                delay: Some(crate::transport::TransportClientReconnectDelay::Fixed(
                    Duration::from_millis(10),
                )),
                maximum_attempts: Some(1),
                ..crate::transport::TransportClientReconnectOptions::default()
            }),
            ..BrokerParticipantOptions::default()
        },
    )
    .unwrap();
    let errors = Arc::new(Mutex::new(Vec::new()));
    let told = Arc::clone(&errors);
    participant.on_error(Arc::new(move |error| {
        told.lock().unwrap().push(error.to_string());
    }));
    let starting = spawn(participant.start());
    let first = script.link(PATIENCE).await.unwrap();
    first.send(connack(&Connack::default()));
    suback_of(&first, 1).await;
    starting.await.unwrap().unwrap();
    first.end();

    // * each link's CONNACK of 0x00 and its DISCONNECT of 0x87, in one write
    for _ in 0..2 {
        let link = script.link(PATIENCE).await.unwrap();
        let mut bytes = connack(&Connack::default());
        bytes.extend(disconnect(0x87));
        link.send(bytes);
        link.end();
        assert!(link.closed(PATIENCE).await, "closed");
        assert_eq!(link.of(Kind::Subscribe), vec![], "its inbox not asked");
    }

    let last = script.link(PATIENCE).await.unwrap();
    last.send(connack(&Connack::default()));
    suback_of(&last, 1).await;
    until(|| participant.is_linked()).await;
    assert_eq!(*errors.lock().unwrap(), Vec::<String>::new());
    last.cut();
    participant.dispose().await;
    script.dispose();
}

// spec 15.24
#[tokio::test]
async fn tells_its_down_to_each_of_its_listeners_though_one_throws_its_participant_linked_again() {
    let script = script().await;
    let adapter = Arc::new(adapter_of(&options_of(&script)));

    adapter.listen(Arc::new(Throwing));

    let participant = BrokerParticipant::new(
        Arc::<MqttBrokerAdapter>::clone(&adapter),
        &BrokerParticipantOptions {
            heartbeat: Some(NEVER),
            ..BrokerParticipantOptions::default()
        },
    )
    .unwrap();
    let starting = spawn(participant.start());
    let first = script.link(PATIENCE).await.unwrap();

    first.send(connack(&Connack::default()));
    suback_of(&first, 1).await;
    crate::testing::patience(PATIENCE, starting)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    first.cut();

    let second = script.link(PATIENCE).await.unwrap();

    second.send(connack(&Connack::default()));
    suback_of(&second, 1).await;
    until_so(|| participant.is_linked()).await;
    assert!(participant.is_linked());
    assert!(adapter.is_linked());
    second.cut();
    participant.dispose().await;
    script.dispose();
}

// spec 15.21, 15.27
#[tokio::test]
async fn refuses_a_name_by_a_disconnect_of_0x87_once_each_publication_before_it_was_answered_by_a_puback_of_two_bytes_of_three_or_of_another_failure()
 {
    // * each PUBACK's Reason Code, none where it is of two bytes; the last refused a publication, and
    // another was taken since
    for codes in [
        vec![None],
        vec![Some(0x00)],
        vec![Some(0x97)],
        vec![Some(0x87), Some(0x00)],
    ] {
        let what = format!("{codes:?}");
        let script = script().await;
        let participant = relinking_over(&options_of(&script));
        let told = told_by(&participant);
        let [permitted, refused] = ["interop", "admin"].map(|name| {
            participant
                .server(&BrokerTransportServerOptions::new([name]))
                .unwrap()
        });
        let starting = spawn(permitted.start());
        let first = script.link(PATIENCE).await.unwrap();

        first.send(connack(&Connack::default()));
        suback_of(&first, 1).await;
        suback_of(&first, 1).await;
        crate::testing::patience(PATIENCE, starting)
            .await
            .unwrap()
            .unwrap()
            .unwrap();

        let mut connecting = Vec::new();

        for code in codes {
            let client = participant
                .client(&BrokerTransportClientOptions::default())
                .unwrap();

            connecting.push(spawn(async move {
                client
                    .connect(&BrokerTransportClientConnectOptions::new("elsewhere"))
                    .await
            }));

            let publish = first.next(Some(Kind::Publish), PATIENCE).await.unwrap();
            let [high, low] = publish.identifier().to_be_bytes();

            first.send(code.map_or_else(
                || vec![0x40, 0x02, high, low],
                |code| puback_bytes(0x40, (publish.identifier(), code)),
            ));
        }

        let failing = spawn(refused.start());

        first.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();
        first.send(disconnect(0x87));
        first.end();
        assert_eq!(
            crate::testing::patience(PATIENCE, failing)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err()
                .to_string(),
            "the broker of ada refused the subscription to bead/s/admin: DISCONNECT 0x87, Not authorized",
            "{what}"
        );

        for connecting in connecting {
            crate::testing::patience(PATIENCE, connecting)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err();
        }

        let second = script.link(PATIENCE).await.unwrap();

        second.send(connack(&Connack::default()));
        suback_of(&second, 1).await;
        suback_of(&second, 1).await;
        until_so(|| participant.is_linked()).await;
        assert!(participant.is_linked(), "{what}");
        assert_eq!(participant.names().len(), 1, "{what}");
        assert_eq!(reports_of(&told), Vec::<String>::new(), "{what}");
        second.cut();
        participant.dispose().await;
        script.dispose();
    }
}
