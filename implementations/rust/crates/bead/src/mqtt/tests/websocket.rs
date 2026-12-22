//! The MQTT 5 adapter over a WebSocket of a peer of the test's own, which answers its upgrade and
//! writes each message itself, its frames among them, or each byte of its answer (MQTT 5.0 §6; spec
//! 15.25). The Rust side's frames are its own, read as they come and written whole; the other sides
//! leave their WebSocket to `MQTT.js` and `MQTTnet`, and meet the fixture over it, as `fixture` does.

use futures_util::{SinkExt, StreamExt};
use http::HeaderValue;
use http::header::{HOST, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_PROTOCOL};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tungstenite::handshake::derive_accept_key;
use tungstenite::handshake::server::{Callback, ErrorResponse, Request, Response};
use tungstenite::protocol::Message;
use tungstenite::protocol::frame::coding::{CloseCode, Data, OpCode};
use tungstenite::protocol::frame::{CloseFrame, Frame};

use super::*;
use crate::testing::patience;

/// What an upgrade's request offered: its subprotocols, and its extensions.
#[derive(Debug)]
struct Offer {
    subprotocol: Option<String>,
    extensions: Option<String>,
    host: Option<String>,
    target: String,
}

/// An upgrade answered with `subprotocol`, none where it is none, its request's offer noted.
struct Answered {
    subprotocol: Option<&'static str>,
    offered: mpsc::UnboundedSender<Offer>,
}

impl Callback for Answered {
    fn on_request(
        self,
        request: &Request,
        mut answer: Response,
    ) -> Result<Response, ErrorResponse> {
        let field = |name| {
            request
                .headers()
                .get(name)
                .and_then(|offered: &HeaderValue| offered.to_str().ok())
                .map(ToOwned::to_owned)
        };

        self.offered
            .send(Offer {
                subprotocol: field(SEC_WEBSOCKET_PROTOCOL),
                extensions: field(SEC_WEBSOCKET_EXTENSIONS),
                host: field(HOST),
                target: request.uri().path_and_query().unwrap().to_string(),
            })
            .ok();

        if let Some(subprotocol) = self.subprotocol {
            answer.headers_mut().insert(
                SEC_WEBSOCKET_PROTOCOL,
                HeaderValue::from_static(subprotocol),
            );
        }

        Ok(answer)
    }
}

/// The options of an adapter of `ID` to the WebSocket `listener` takes, at `/mqtt`.
fn options_over(listener: &TcpListener) -> MqttBrokerAdapterOptions {
    let port = listener.local_addr().unwrap().port();
    let mut options = MqttBrokerAdapterOptions::new(format!("ws://127.0.0.1:{port}/mqtt"), ID);

    options.password = Some(PASSWORD.to_owned());

    options
}

/// The next binary message `peer` reads, the others passed.
async fn binary_of<S>(peer: &mut S) -> Vec<u8>
where
    S: StreamExt<Item = Result<Message, tungstenite::Error>> + Unpin,
{
    loop {
        match peer.next().await {
            Some(Ok(Message::Binary(bytes))) => return bytes.to_vec(),
            Some(Ok(_)) => {}
            other => panic!("no binary message: {other:?}"),
        }
    }
}

/// The WebSocket `listener` takes next, its upgrade answered with subprotocol `mqtt`.
async fn accepted(
    listener: &TcpListener,
    offered: mpsc::UnboundedSender<Offer>,
) -> tokio_tungstenite::WebSocketStream<TcpStream> {
    let (socket, _) = listener.accept().await.unwrap();

    tokio_tungstenite::accept_hdr_async(
        socket,
        Answered {
            subprotocol: Some("mqtt"),
            offered,
        },
    )
    .await
    .unwrap()
}

// The identity twin's WebSocket path, its upgrade and raw CONNECT captured by the scripted peer.
pub(super) async fn identity_over(host: &str, query: &str) {
    let listener = TcpListener::bind(if host == "[::1]" {
        "[::1]:0"
    } else {
        "127.0.0.1:0"
    })
    .await
    .unwrap();
    let port = listener.local_addr().unwrap().port();
    let options = MqttBrokerAdapterOptions::new(format!("ws://{host}:{port}/mqtt?{query}"), ID);
    let adapter = adapter_of(&options);
    let (offered, mut offers) = mpsc::unbounded_channel();
    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;
        let connect = binary_of(&mut peer).await;

        assert_connect_identity(&connect);
        peer.send(Message::Binary(Bytes::from(connack(&Connack::default()))))
            .await
            .unwrap();
        while let Some(Ok(_)) = peer.next().await {}
    });

    adapter.start(BrokerStart::default()).await.unwrap();
    let offer = patience(PATIENCE, offers.recv()).await.unwrap().unwrap();

    assert_eq!(offer.target, format!("/mqtt?{query}"));
    assert_eq!(
        offer.host.as_deref(),
        Some(format!("{host}:{port}").as_str())
    );
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

/// What a link of `adapter` over the WebSocket `listener` takes once gives: its upgrade's `Host`,
/// and whether it was linked and secure. Its CONNECT is answered, and it stops after.
pub(super) async fn host_of_a_link_over(
    listener: TcpListener,
    adapter: &MqttBrokerAdapter,
) -> (Option<String>, bool) {
    let (offered, mut offers) = mpsc::unbounded_channel();
    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;

        assert_eq!(binary_of(&mut peer).await[0], 0x10, "a CONNECT");
        peer.send(Message::Binary(Bytes::from(connack(&Connack::default()))))
            .await
            .unwrap();

        while let Some(Ok(_)) = peer.next().await {}
    });

    adapter.start(BrokerStart::default()).await.unwrap();

    let linked = adapter.is_linked() && adapter.is_secure();
    let offer = patience(PATIENCE, offers.recv()).await.unwrap().unwrap();

    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();

    (offer.host, linked)
}

/// The upgrade's request `socket` reads, whole, and the `Sec-WebSocket-Accept` its key asks.
async fn request_on(socket: &mut TcpStream) -> (String, String) {
    let mut request = Vec::new();

    while !request.ends_with(b"\r\n\r\n") {
        let mut byte = [0];

        socket.read_exact(&mut byte).await.unwrap();
        request.extend_from_slice(&byte);
    }

    let request = String::from_utf8(request).unwrap();
    let key = request
        .lines()
        .find_map(|line| {
            line.split_once(':')
                .filter(|(name, _)| name.eq_ignore_ascii_case("sec-websocket-key"))
                .map(|(_, key)| key.trim().to_owned())
        })
        .unwrap();
    let accept = derive_accept_key(key.as_bytes());

    (request, accept)
}

/// `payload` as one final, unmasked binary frame, as a server writes one.
fn frame_of(payload: &[u8]) -> Vec<u8> {
    let mut frame = vec![0x82, u8::try_from(payload.len()).unwrap()];

    frame.extend_from_slice(payload);
    frame
}

// spec 15.25
#[tokio::test]
async fn links_over_a_websocket_of_subprotocol_mqtt_each_packet_one_binary_message_a_packet_across_messages_read_whole_and_a_text_message_its_link_lost()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = adapter_of(&options_over(&listener));
    let heard = heard_of(&adapter);
    let (offered, mut offers) = mpsc::unbounded_channel();
    let (went, mut sent) = mpsc::unbounded_channel::<Vec<u8>>();
    let (texting, mut text) = mpsc::unbounded_channel::<()>();
    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;
        let connect = binary_of(&mut peer).await;

        went.send(connect).ok();

        // * a ping between, and the CONNACK across two messages, read whole
        let answer = connack(&Connack::default());
        let (opening, closing) = answer.split_at(2);

        peer.send(Message::Ping(Bytes::new())).await.unwrap();
        peer.send(Message::Binary(Bytes::copy_from_slice(opening)))
            .await
            .unwrap();
        peer.send(Message::Binary(Bytes::copy_from_slice(closing)))
            .await
            .unwrap();

        let published = binary_of(&mut peer).await;
        let at = 4_usize.saturating_add(usize::from(published[3]));
        let identifier = u16::from_be_bytes([published[at], published[at.saturating_add(1)]]);

        went.send(published).ok();
        peer.send(Message::Binary(Bytes::from(puback(identifier, 0))))
            .await
            .unwrap();
        text.recv().await;
        peer.send(Message::Text("no packet".into())).await.ok();
        // its end read to its close
        while let Some(Ok(_)) = peer.next().await {}
    });

    adapter.start(BrokerStart::default()).await.unwrap();
    assert_eq!(
        offers.recv().await.unwrap().subprotocol.as_deref(),
        Some("mqtt"),
        "its subprotocol asked"
    );
    assert_eq!(
        sent.recv().await.unwrap()[0],
        0x10,
        "a CONNECT, one message"
    );
    assert!(adapter.is_linked(), "linked");
    assert_eq!(
        adapter.publish(publication(inbox(), b"one")).await.unwrap(),
        BrokerPublished::Taken,
        "its PUBACK read"
    );
    assert_eq!(
        sent.recv().await.unwrap()[0],
        0x32,
        "a PUBLISH, one message"
    );

    texting.send(()).unwrap();
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(heard.downs(), vec![down(false)], "its link lost");
    assert!(!adapter.is_linked(), "down");
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

// spec 15.25
#[tokio::test]
async fn reads_a_packet_across_two_websocket_messages_whole() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = adapter_of(&options_over(&listener));
    let (offered, _offers) = mpsc::unbounded_channel();
    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;

        assert_eq!(binary_of(&mut peer).await[0], 0x10, "a CONNECT");

        let answer = connack(&Connack::default());
        let (opening, closing) = answer.split_at(3);

        peer.send(Message::Binary(Bytes::copy_from_slice(opening)))
            .await
            .unwrap();
        peer.send(Message::Binary(Bytes::copy_from_slice(closing)))
            .await
            .unwrap();

        while let Some(Ok(_)) = peer.next().await {}
    });

    adapter.start(BrokerStart::default()).await.unwrap();
    assert!(
        adapter.is_linked(),
        "its CONNACK read whole across two messages"
    );
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

// spec 15.25
#[tokio::test]
async fn offers_no_extension_in_its_websocket_s_upgrade_to_its_broker_permessage_deflate_among_them()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = adapter_of(&options_over(&listener));
    let (offered, mut offers) = mpsc::unbounded_channel();
    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;

        assert_eq!(binary_of(&mut peer).await[0], 0x10, "a CONNECT");
        peer.send(Message::Binary(Bytes::from(connack(&Connack::default()))))
            .await
            .unwrap();

        while let Some(Ok(_)) = peer.next().await {}
    });

    adapter.start(BrokerStart::default()).await.unwrap();

    let offer = offers.recv().await.unwrap();

    assert_eq!(offer.extensions, None, "no extension offered");
    assert_eq!(
        offer.subprotocol.as_deref(),
        Some("mqtt"),
        "its subprotocol asked alone"
    );
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

// spec 15.25
#[tokio::test]
async fn fails_its_start_over_a_websocket_whose_upgrade_answers_no_subprotocol_mqtt() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = adapter_of(&options_over(&listener));
    let (offered, _offers) = mpsc::unbounded_channel();
    let peer = spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();

        if let Ok(mut peer) = tokio_tungstenite::accept_hdr_async(
            socket,
            Answered {
                subprotocol: None,
                offered,
            },
        )
        .await
        {
            while let Some(Ok(_)) = peer.next().await {}
        }
    });
    let failure = adapter.start(BrokerStart::default()).await.unwrap_err();

    // * its own judgement of the 101 refuses it
    assert!(
        message_of(&failure).starts_with("the link of ada ended before its CONNACK: ")
            && message_of(&failure).to_lowercase().contains("subprotocol"),
        "{failure}"
    );
    assert!(!adapter.is_linked(), "down");
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

// RFC 6455 §4.1
#[tokio::test]
async fn fails_its_start_over_a_websocket_whose_upgrade_is_no_101_accepts_another_key_or_names_an_extension()
 {
    let answers = [
        ("a 200", "200, not 101"),
        ("another key", "no Sec-WebSocket-Accept of its key"),
        (
            "an extension",
            "the extension permessage-deflate, none offered",
        ),
    ];

    for (answer, said) in answers {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let adapter = adapter_of(&options_over(&listener));
        let peer = spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (_, accept) = request_on(&mut socket).await;
            let written = match answer {
                "a 200" => "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n".to_owned(),
                "another key" => "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\
                                  Connection: Upgrade\r\n\
                                  Sec-WebSocket-Accept: AAAAAAAAAAAAAAAAAAAAAAAAAAA=\r\n\
                                  Sec-WebSocket-Protocol: mqtt\r\n\r\n"
                    .to_owned(),
                _ => format!(
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\
                     Connection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\
                     Sec-WebSocket-Protocol: mqtt\r\n\
                     Sec-WebSocket-Extensions: permessage-deflate\r\n\r\n"
                ),
            };

            socket.write_all(written.as_bytes()).await.unwrap();

            let mut rest = Vec::new();

            socket.read_to_end(&mut rest).await.ok();
        });
        let failure = adapter.start(BrokerStart::default()).await.unwrap_err();

        assert!(
            message_of(&failure).starts_with("the link of ada ended before its CONNACK: ")
                && message_of(&failure).contains(said),
            "{answer}: {failure}"
        );
        assert!(!adapter.is_linked(), "{answer}: down");
        adapter.stop().await;
        patience(PATIENCE, peer).await.unwrap().unwrap();
    }
}

// RFC 6455 §4.1, RFC 9110 §7.6.1
#[tokio::test]
async fn opens_its_websocket_on_a_101_whose_connection_lists_upgrade_among_other_tokens_reading_what_came_behind_it()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = adapter_of(&options_over(&listener));
    let (requested, mut request) = mpsc::unbounded_channel::<String>();
    let peer = spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let (asked, accept) = request_on(&mut socket).await;
        let mut written = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\
             Connection: keep-alive, Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\
             Sec-WebSocket-Protocol: mqtt\r\n\r\n"
        )
        .into_bytes();

        requested.send(asked).ok();
        // * its CONNACK in the same write as its 101
        written.extend_from_slice(&frame_of(&connack(&Connack::default())));
        socket.write_all(&written).await.unwrap();

        let mut broker = Raw {
            socket,
            held: Vec::new(),
        };

        // * its close answered, then its connection ended
        while let Some((opcode, _)) = broker.next().await {
            if opcode == 0x8 {
                broker.write(&close_frame_of(&[0x03, 0xE8])).await;
                broker.end().await;
            }
        }
    });

    adapter.start(BrokerStart::default()).await.unwrap();
    assert!(adapter.is_linked(), "linked on the CONNACK behind its 101");

    let asked = request.recv().await.unwrap();

    assert!(
        asked.starts_with("GET /mqtt HTTP/1.1\r\n")
            && asked.contains("\r\nUpgrade: websocket\r\n")
            && asked.contains("\r\nConnection: Upgrade\r\n")
            && asked.contains("\r\nSec-WebSocket-Version: 13\r\n")
            && asked.contains("\r\nSec-WebSocket-Protocol: mqtt\r\n"),
        "its upgrade asked as RFC 6455 §4.1 has it: {asked}"
    );
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

// RFC 6455 §5.5.2, §5.5.3
#[tokio::test]
async fn answers_a_ping_with_a_pong_of_its_payload_between_a_message_s_fragments() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = adapter_of(&options_over(&listener));
    let (offered, _offers) = mpsc::unbounded_channel();
    let (ponged, mut pong) = mpsc::unbounded_channel::<Bytes>();
    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;

        assert_eq!(binary_of(&mut peer).await[0], 0x10, "a CONNECT");

        let answer = connack(&Connack::default());
        let (opening, closing) = answer.split_at(2);

        peer.send(Message::Frame(Frame::message(
            opening.to_vec(),
            OpCode::Data(Data::Binary),
            false,
        )))
        .await
        .unwrap();
        peer.send(Message::Ping(Bytes::from_static(b"beat")))
            .await
            .unwrap();
        peer.send(Message::Frame(Frame::message(
            closing.to_vec(),
            OpCode::Data(Data::Continue),
            true,
        )))
        .await
        .unwrap();

        loop {
            match peer.next().await {
                Some(Ok(Message::Pong(payload))) => {
                    ponged.send(payload).ok();
                }
                Some(Ok(_)) => {}
                None | Some(Err(_)) => return,
            }
        }
    });

    adapter.start(BrokerStart::default()).await.unwrap();
    assert!(adapter.is_linked(), "its CONNACK read across its fragments");
    assert_eq!(
        pong.recv().await.unwrap(),
        Bytes::from_static(b"beat"),
        "its ping answered with the pong of its payload"
    );
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

#[tokio::test]
async fn loses_its_link_once_its_mqtt_websocket_peer_closes_or_ends_without_a_close_frame() {
    for clean in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let adapter = adapter_of(&options_over(&listener));
        let heard = heard_of(&adapter);
        let (offered, _offers) = mpsc::unbounded_channel();
        let (ending, ended) = tokio::sync::oneshot::channel::<()>();
        let peer = spawn(async move {
            let mut peer = accepted(&listener, offered).await;

            assert_eq!(binary_of(&mut peer).await[0], 0x10, "a CONNECT");
            peer.send(Message::Binary(Bytes::from(connack(&Connack::default()))))
                .await
                .unwrap();
            ended.await.unwrap();

            if clean {
                peer.close(None).await.unwrap();
                // * its close of no body answered with 1000 (RFC 6455 §5.5.1)
                assert_eq!(
                    peer.next().await.unwrap().unwrap(),
                    Message::Close(Some(normal_closure())),
                    "its close answered"
                );
            }
        });

        adapter.start(BrokerStart::default()).await.unwrap();
        assert!(
            adapter.is_linked(),
            "clean {clean}: linked before its peer ends"
        );
        ending.send(()).unwrap();
        until(|| !heard.downs().is_empty()).await;
        assert_eq!(heard.downs(), vec![down(false)], "clean {clean}: lost once");
        assert!(
            !adapter.is_linked(),
            "clean {clean}: the connection ends its link"
        );
        adapter.stop().await;
        patience(PATIENCE, peer).await.unwrap().unwrap();
    }
}

// * a close whose reason is no UTF-8 ends the link as any close does, its reason never read, answered
// with a close of no body (RFC 6455 §5.5.1): `ws` sends 1007 for it, .NET 1002, a row of
// docs/support.md
#[tokio::test]
async fn answers_its_broker_s_close_whose_reason_is_no_utf_8_with_a_close_of_no_body_its_link_lost()
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = adapter_of(&options_over(&listener));
    let heard = heard_of(&adapter);
    let (offered, _offers) = mpsc::unbounded_channel();
    let (ending, ended) = tokio::sync::oneshot::channel::<()>();
    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;

        assert_eq!(binary_of(&mut peer).await[0], 0x10, "a CONNECT");
        peer.send(Message::Binary(Bytes::from(connack(&Connack::default()))))
            .await
            .unwrap();
        ended.await.unwrap();
        // a close of 1000 whose reason is no UTF-8, written raw, as a server sends one
        peer.get_mut()
            .write_all(&[0x88, 0x04, 0x03, 0xE8, 0xFF, 0xFE])
            .await
            .unwrap();

        assert!(
            matches!(peer.next().await, Some(Ok(Message::Close(None)))),
            "answered with a close of no body"
        );
    });

    adapter.start(BrokerStart::default()).await.unwrap();
    assert!(adapter.is_linked(), "linked before its broker closes");
    ending.send(()).unwrap();
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(heard.downs(), vec![down(false)], "lost once");
    assert!(!adapter.is_linked(), "its close ends its link");
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

#[tokio::test]
async fn ends_its_mqtt_websocket_with_a_close_frame_after_its_disconnect_packet() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = adapter_of(&options_over(&listener));
    let heard = heard_of(&adapter);
    let (offered, _offers) = mpsc::unbounded_channel();
    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;

        assert_eq!(binary_of(&mut peer).await[0], 0x10, "a CONNECT");
        peer.send(Message::Binary(Bytes::from(connack(&Connack::default()))))
            .await
            .unwrap();
        assert_eq!(
            binary_of(&mut peer).await,
            [0xE0, 0],
            "its clean DISCONNECT"
        );
        assert_eq!(
            peer.next().await.unwrap().unwrap(),
            Message::Close(Some(normal_closure())),
            "its WebSocket close of 1000 follows, its reason empty"
        );
        // * its close answered, then its connection ended
        while let Some(Ok(_)) = peer.next().await {}
    });

    adapter.start(BrokerStart::default()).await.unwrap();
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
    assert!(!adapter.is_linked(), "stopped");
    assert!(
        heard.downs().is_empty(),
        "its own stop reports no lost link"
    );
}

// [MQTT-6.0.0-2] lets a WebSocket message hold several packets: each held to its Maximum Packet
// Size alone, on every side
#[tokio::test]
async fn reads_a_websocket_message_of_two_packets_past_its_maximum_packet_size_together_each_within_it()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut options = options_over(&listener);

    options.maximum_packet_size = Some(1_024);

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let (offered, _offers) = mpsc::unbounded_channel();
    let (sending, sent) = tokio::sync::oneshot::channel::<()>();
    let packet = publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        payload: vec![0; 680],
        ..Publish::default()
    });
    let two = Bytes::from([packet.as_slice(), packet.as_slice()].concat());

    assert!(
        packet.len() < 1_024 && two.len() > 1_024 + 14,
        "two packets past it together, each within it"
    );

    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;

        assert_eq!(binary_of(&mut peer).await[0], 0x10, "a CONNECT");
        peer.send(Message::Binary(Bytes::from(connack(&Connack::default()))))
            .await
            .unwrap();
        sent.await.unwrap();
        peer.send(Message::Binary(two)).await.unwrap();

        while let Some(Ok(_)) = peer.next().await {}
    });

    adapter.start(BrokerStart::default()).await.unwrap();
    sending.send(()).unwrap();
    until(|| heard.messages().len() == 2).await;
    assert!(heard.downs().is_empty(), "its link kept");
    assert!(adapter.is_linked(), "linked");
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

// * a packet past its Maximum Packet Size judged at its Remaining Length, as its bytes come, before
// its message's next fragment (spec 15.29): a row of docs/support.md
#[tokio::test]
async fn loses_its_link_on_the_first_fragment_of_a_websocket_message_holding_a_packet_past_its_maximum_packet_size_read_at_its_remaining_length()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut options = options_over(&listener);

    options.maximum_packet_size = Some(1_024);

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let (offered, _offers) = mpsc::unbounded_channel();
    let (sending, sent) = tokio::sync::oneshot::channel::<()>();
    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;

        assert_eq!(binary_of(&mut peer).await[0], 0x10, "a CONNECT");
        peer.send(Message::Binary(Bytes::from(connack(&Connack::default()))))
            .await
            .unwrap();
        sent.await.unwrap();
        // * a PUBLISH of 2,003 bytes announced, its message's first fragment alone, never ended
        peer.send(Message::Frame(Frame::message(
            vec![0x30, 0xD0, 0x0F, 0x00, 0x09],
            OpCode::Data(Data::Binary),
            false,
        )))
        .await
        .unwrap();

        while let Some(Ok(message)) = peer.next().await {
            assert!(
                !matches!(message, Message::Binary(_)),
                "no DISCONNECT on the failed connection"
            );
        }
    });

    adapter.start(BrokerStart::default()).await.unwrap();
    sending.send(()).unwrap();
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(
        heard.downs(),
        vec![down(false)],
        "its packet past its bound loses the link once, its message never ended"
    );
    assert!(heard.messages().is_empty(), "nothing of it handed on");
    assert!(!adapter.is_linked(), "down");
    adapter.stop().await;
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

// spec 15.39
#[tokio::test]
async fn links_over_wss_to_a_broker_under_the_authorities_it_is_given() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    // * the test kit's TLS front, under a leaf of the PKI's root, before a WebSocket answered by hand
    let front = tls::TlsFront::to(
        port,
        &tls::PkiServerOptions {
            leaf: Some(tls::PkiLeaf::Named),
            requires_certificate: Some(false),
            ..tls::PkiServerOptions::default()
        },
    )
    .await
    .unwrap();
    let mut options =
        MqttBrokerAdapterOptions::new(format!("wss://localhost:{}/mqtt", front.port()), ID);

    options.password = Some(PASSWORD.to_owned());
    options.tls = Some(TlsOptions {
        authorities: Some(tls::pki("root.pem").unwrap()),
        ..TlsOptions::default()
    });

    let adapter = adapter_of(&options);
    let (offered, _offers) = mpsc::unbounded_channel();
    let peer = spawn(async move {
        let mut peer = accepted(&listener, offered).await;

        assert_eq!(binary_of(&mut peer).await[0], 0x10, "a CONNECT");
        peer.send(Message::Binary(Bytes::from(connack(&Connack::default()))))
            .await
            .unwrap();

        while let Some(Ok(_)) = peer.next().await {}
    });

    adapter.start(BrokerStart::default()).await.unwrap();
    assert!(adapter.is_linked(), "linked");
    assert!(adapter.is_secure(), "secure");
    adapter.stop().await;
    front.dispose();
    patience(PATIENCE, peer).await.unwrap().unwrap();
}

// ── Its close (spec 15.26; RFC 6455 §5.5.1, §7.1.1) ─────────────────────────────────────────

// how long its closing handshake runs at most, from its close or the broker's it answered
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

// a millisecond short of it
const JUST_BEFORE_CLOSE_TIMEOUT: Duration = Duration::from_millis(4_999);

// what a broker waits in real time to see nothing come, its test clock still
const QUIET: Duration = Duration::from_millis(250);

// what a test waits past a settle for a down that would come late
const LATE: Duration = Duration::from_millis(1_500);

/// A close of 1000 with an empty reason, as tungstenite reads one.
fn normal_closure() -> CloseFrame {
    CloseFrame {
        code: CloseCode::Normal,
        reason: "".into(),
    }
}

/// A close of `body`, unmasked, as a server writes one.
fn close_frame_of(body: &[u8]) -> Vec<u8> {
    let mut frame = vec![0x88, u8::try_from(body.len()).unwrap()];

    frame.extend_from_slice(body);
    frame
}

/// The next frame of `bytes` a client wrote, its opcode and its payload unmasked, and the bytes it
/// took; none while more are wanted.
fn unmasked_of(bytes: &[u8]) -> Option<((u8, Vec<u8>), usize)> {
    let [first, second, rest @ ..] = bytes else {
        return None;
    };

    assert_eq!(first & 0x80, 0x80, "a final frame");
    assert_eq!(second & 0x80, 0x80, "a masked frame, a client's");

    let (length, rest, head) = match second & 0x7F {
        126 => {
            let (length, rest) = rest.split_first_chunk::<2>()?;

            (usize::from(u16::from_be_bytes(*length)), rest, 4)
        }
        127 => {
            let (length, rest) = rest.split_first_chunk::<8>()?;

            (
                usize::try_from(u64::from_be_bytes(*length)).unwrap(),
                rest,
                10,
            )
        }
        length => (usize::from(length), rest, 2),
    };

    let (mask, rest) = rest.split_first_chunk::<4>()?;
    let payload: Vec<u8> = rest
        .get(..length)?
        .iter()
        .zip(mask.iter().cycle())
        .map(|(byte, mask)| byte ^ mask)
        .collect();
    let taken = [head, mask.len(), payload.len()].iter().sum();

    Some(((first & 0x0F, payload), taken))
}

/// A broker's end of an MQTT WebSocket, its upgrade answered by hand and its frames read and
/// written raw: it answers nothing of its own.
pub(in crate::mqtt) struct Raw {
    socket: TcpStream,
    held: Vec<u8>,
}

impl Raw {
    /// The WebSocket `listener` takes next, its upgrade answered with subprotocol `mqtt`.
    async fn accepted(listener: &TcpListener) -> Self {
        let (mut socket, _) = listener.accept().await.unwrap();
        let (_, accept) = request_on(&mut socket).await;

        socket
            .write_all(
                format!(
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\
                     Connection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\
                     Sec-WebSocket-Protocol: mqtt\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();

        Self {
            socket,
            held: Vec::new(),
        }
    }

    /// The next frame the client wrote, its opcode and its payload; none at its connection's end,
    /// a FIN, and the error of a reset.
    pub(in crate::mqtt) async fn frame(&mut self) -> std::io::Result<Option<(u8, Vec<u8>)>> {
        loop {
            if let Some((frame, taken)) = unmasked_of(&self.held) {
                self.held.drain(..taken);

                return Ok(Some(frame));
            }

            let mut bytes = [0; 4_096];
            let read = self.socket.read(&mut bytes).await?;

            if read == 0 {
                assert!(self.held.is_empty(), "no frame cut short at its end");

                return Ok(None);
            }

            self.held.extend_from_slice(&bytes[..read]);
        }
    }

    /// The next frame the client wrote, within the patience.
    async fn next(&mut self) -> Option<(u8, Vec<u8>)> {
        patience(PATIENCE, self.frame()).await.unwrap().unwrap()
    }

    /// The payload of the next frame, a binary one.
    pub(in crate::mqtt) async fn binary(&mut self) -> Vec<u8> {
        let (opcode, payload) = self.next().await.expect("a binary frame");

        assert_eq!(opcode, 0x2, "a binary frame");
        payload
    }

    /// The body of the next frame, a close.
    pub(in crate::mqtt) async fn close(&mut self) -> Vec<u8> {
        let (opcode, body) = self.next().await.expect("a close");

        assert_eq!(opcode, 0x8, "a close: {body:02x?}");
        body
    }

    /// Whether the client's connection ended, a FIN read, within the patience, no frame before it.
    async fn ended(&mut self) -> bool {
        matches!(patience(PATIENCE, self.frame()).await, Ok(Ok(None)))
    }

    /// Whether nothing came for `QUIET`, neither a frame nor the connection's end.
    async fn is_quiet(&mut self) -> bool {
        patience(QUIET, self.frame()).await.is_err()
    }

    pub(in crate::mqtt) async fn write(&mut self, bytes: &[u8]) {
        self.socket.write_all(bytes).await.unwrap();
    }

    /// Its CONNECT read, and its CONNACK sent.
    async fn connacked(&mut self) {
        assert_eq!(self.binary().await[0], 0x10, "a CONNECT");
        self.write(&frame_of(&connack(&Connack::default()))).await;
    }

    /// Its own writing ended, TCP's half-close.
    pub(in crate::mqtt) async fn end(&mut self) {
        self.socket.shutdown().await.unwrap();
    }

    /// Whether a ping it writes meets a reset within `wait`: the client's connection closed whole,
    /// its writing ended before, reads a write of its broker's no more.
    async fn is_reset_within(&mut self, wait: Duration) -> bool {
        let started = Instant::now();

        while started.elapsed() < wait {
            if self.socket.write_all(&[0x89, 0x00]).await.is_err() {
                return true;
            }

            let mut bytes = [0; 64];

            if let Ok(Err(_)) =
                patience(Duration::from_millis(20), self.socket.read(&mut bytes)).await
            {
                return true;
            }

            rest(Duration::from_millis(20)).await;
        }

        false
    }
}

/// An adapter over the WebSocket `listener` takes, on `clock` where one is given, its connect
/// timeout `connect_timeout` where one is given.
pub(in crate::mqtt) fn closing_adapter_of(
    listener: &TcpListener,
    (clock, connect_timeout): (Option<&Arc<SteppingClock>>, Option<Duration>),
) -> MqttBrokerAdapter {
    let mut options = options_over(listener);

    if let Some(clock) = clock {
        options.clock = Some(Arc::<SteppingClock>::clone(clock));
    }

    options.connect_timeout = connect_timeout;

    adapter_of(&options)
}

/// `adapter` linked over the WebSocket `listener` takes: the broker's end.
pub(in crate::mqtt) async fn linked_over(
    adapter: &MqttBrokerAdapter,
    listener: &TcpListener,
) -> Raw {
    let starting = adapter.start(BrokerStart::default());
    let mut broker = Raw::accepted(listener).await;

    broker.connacked().await;
    patience(PATIENCE, starting).await.unwrap().unwrap();
    assert!(adapter.is_linked(), "linked");

    broker
}

/// Its stop asked of `adapter`, its DISCONNECT and its close of 1000 read: the stop.
async fn stopped_over(adapter: &MqttBrokerAdapter, broker: &mut Raw) -> JoinHandle<()> {
    let stopping = spawn(adapter.stop());

    assert_eq!(broker.binary().await, [0xE0, 0], "its DISCONNECT of 0x00");
    assert_eq!(broker.close().await, [0x03, 0xE8], "its close of 1000");

    stopping
}

/// Polls until `clock` holds a timer due in `due`.
async fn armed(clock: &SteppingClock, due: Duration) {
    until(|| clock.dues().contains(&due)).await;
    assert!(clock.dues().contains(&due), "a timer due in {due:?}");
}

#[tokio::test]
async fn holds_its_stop_over_an_mqtt_websocket_until_its_broker_s_close_and_the_end_of_its_connection()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let adapter = closing_adapter_of(&listener, (Some(&clock), None));
    let heard = heard_of(&adapter);
    let mut broker = linked_over(&adapter, &listener).await;
    let stopping = stopped_over(&adapter, &mut broker).await;

    armed(&clock, CLOSE_TIMEOUT).await;
    clock.advance(JUST_BEFORE_CLOSE_TIMEOUT).await;
    assert!(broker.is_quiet().await, "nothing written after its close");
    assert!(
        !stopping.is_finished(),
        "its stop awaits its broker's close"
    );

    broker.write(&close_frame_of(&[0x03, 0xE8])).await;
    // * both closes passed: its writing ended (RFC 6455 §7.1.1)
    assert!(
        broker.ended().await,
        "its writing ended, no frame after its close"
    );
    rest(QUIET).await;
    assert!(
        !stopping.is_finished(),
        "its stop awaits its broker's end of the connection"
    );

    broker.end().await;
    patience(PATIENCE, stopping).await.unwrap().unwrap();
    assert!(heard.downs().is_empty(), "no down for its own stop");
}

#[tokio::test]
async fn drains_its_mqtt_websocket_without_answering_a_ping_after_its_close() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (None, None));
    let mut broker = linked_over(&adapter, &listener).await;
    let stopping = stopped_over(&adapter, &mut broker).await;

    broker.write(b"\x89\x04beat").await;
    assert!(broker.is_quiet().await, "no frame or end after the Ping");
    assert!(!stopping.is_finished());

    broker.write(&close_frame_of(&[0x03, 0xE8])).await;
    assert!(broker.ended().await, "only a FIN after the broker's close");
    assert!(!stopping.is_finished());

    broker.end().await;
    patience(PATIENCE, stopping).await.unwrap().unwrap();
}

#[tokio::test]
async fn ends_its_stop_over_an_mqtt_websocket_once_its_connect_timeout_passed_its_broker_silent_after_its_close()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let adapter = closing_adapter_of(&listener, (Some(&clock), Some(Duration::from_millis(500))));
    let heard = heard_of(&adapter);
    let mut broker = linked_over(&adapter, &listener).await;
    let stopping = stopped_over(&adapter, &mut broker).await;

    armed(&clock, CLOSE_TIMEOUT).await;
    clock.advance(Duration::from_millis(499)).await;
    assert!(
        broker.is_quiet().await,
        "nothing within its connect timeout"
    );
    assert!(!stopping.is_finished(), "its stop awaits its broker");

    clock.advance(Duration::from_millis(1)).await;
    patience(PATIENCE, stopping).await.unwrap().unwrap();
    assert!(
        broker.ended().await,
        "its connection ended at its connect timeout, no reset, no frame after its close"
    );
    rest(LATE).await;
    assert!(heard.downs().is_empty(), "no down for its own stop");
}

#[tokio::test]
async fn ends_its_stop_over_an_mqtt_websocket_five_seconds_after_its_close_its_broker_silent() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let adapter = closing_adapter_of(&listener, (Some(&clock), Some(Duration::from_secs(30))));
    let heard = heard_of(&adapter);
    let mut broker = linked_over(&adapter, &listener).await;
    let stopping = stopped_over(&adapter, &mut broker).await;

    armed(&clock, CLOSE_TIMEOUT).await;
    clock.advance(JUST_BEFORE_CLOSE_TIMEOUT).await;
    assert!(broker.is_quiet().await, "nothing within its close bound");
    assert!(!stopping.is_finished(), "its stop awaits its broker");

    clock.advance(Duration::from_millis(1)).await;
    patience(PATIENCE, stopping).await.unwrap().unwrap();
    assert!(
        broker.ended().await,
        "its connection ended at its close bound, no reset, no frame after its close"
    );
    rest(LATE).await;
    assert!(heard.downs().is_empty(), "no down for its own stop");
}

// * Mosquitto's: on its DISCONNECT, its close of 1000 and its half-close, in either order against
// the client's close
#[tokio::test]
async fn sends_one_close_of_1000_at_its_stop_over_an_mqtt_websocket_whose_broker_closes_as_it_reads_its_disconnect()
 {
    for _ in 0..10 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let adapter = closing_adapter_of(&listener, (None, None));
        let heard = heard_of(&adapter);
        let mut broker = linked_over(&adapter, &listener).await;
        let stopping = spawn(adapter.stop());

        assert_eq!(broker.binary().await, [0xE0, 0], "its DISCONNECT of 0x00");
        broker.write(&close_frame_of(&[0x03, 0xE8])).await;
        broker.end().await;

        let mut frames = Vec::new();

        while let Some(frame) = broker.next().await {
            frames.push(frame);
        }

        assert_eq!(
            frames,
            vec![(0x8, vec![0x03, 0xE8])],
            "one close of 1000, then its end, no reset"
        );
        patience(PATIENCE, stopping).await.unwrap().unwrap();
        rest(LATE).await;
        assert!(heard.downs().is_empty(), "no down for its own stop");
    }
}

#[tokio::test]
async fn answers_its_broker_s_close_over_an_mqtt_websocket_with_its_code_and_reason_its_link_lost_as_it_reads_it()
 {
    let bodies: [&[u8]; 3] = [b"\x03\xE9going away", &[0x03, 0xE8], &[0x03, 0xF4]];

    for body in bodies {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let adapter = closing_adapter_of(&listener, (None, None));
        let heard = heard_of(&adapter);
        let mut broker = linked_over(&adapter, &listener).await;

        broker.write(&close_frame_of(body)).await;
        assert_eq!(
            broker.close().await,
            body,
            "{body:02x?}: its code and its reason"
        );
        until(|| !heard.downs().is_empty()).await;
        assert_eq!(
            heard.downs(),
            vec![down(false)],
            "{body:02x?}: lost as it is read, its broker holding its connection"
        );
        assert!(!adapter.is_linked(), "{body:02x?}: down");

        broker.end().await;
        assert!(
            broker.ended().await,
            "{body:02x?}: no frame after its answer, then its end"
        );
        rest(LATE).await;
        assert_eq!(heard.downs(), vec![down(false)], "{body:02x?}: one down");
        adapter.stop().await;
    }
}

#[tokio::test]
async fn ends_its_mqtt_websocket_five_seconds_after_its_broker_s_close_its_broker_keeping_the_connection_open()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let adapter = closing_adapter_of(&listener, (Some(&clock), Some(Duration::from_secs(1))));
    let heard = heard_of(&adapter);
    let mut broker = linked_over(&adapter, &listener).await;

    broker.write(&close_frame_of(&[0x03, 0xE8])).await;
    assert_eq!(broker.close().await, [0x03, 0xE8], "its close answered");
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(heard.downs(), vec![down(false)], "its link lost");
    // ! its writing ended once both closes passed (RFC 6455 §7.1.1), a FIN its broker reads at
    // once: its connection's end whole is read as the reset a write of its broker's meets
    assert!(broker.ended().await, "its writing ended after its answer");

    armed(&clock, CLOSE_TIMEOUT).await;
    clock.advance(JUST_BEFORE_CLOSE_TIMEOUT).await;
    assert!(
        !broker.is_reset_within(QUIET).await,
        "its connection still read within its close bound"
    );

    clock.advance(Duration::from_millis(1)).await;
    assert!(
        broker.is_reset_within(PATIENCE).await,
        "its connection ended whole at its close bound"
    );
    adapter.stop().await;
}

#[tokio::test]
async fn hands_on_and_acknowledges_nothing_its_broker_sends_over_an_mqtt_websocket_once_its_disconnect_went()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (None, None));
    let heard = heard_of(&adapter);
    let mut broker = linked_over(&adapter, &listener).await;
    let stopping = spawn(adapter.stop());

    assert_eq!(broker.binary().await, [0xE0, 0], "its DISCONNECT of 0x00");
    broker
        .write(&frame_of(&publish(&Publish {
            topic: "bead/i/ada".to_owned(),
            identifier: Some(7),
            payload: b"late".to_vec(),
            ..Publish::default()
        })))
        .await;
    assert_eq!(
        broker.close().await,
        [0x03, 0xE8],
        "its close of 1000, no PUBACK before it"
    );
    broker.write(&close_frame_of(&[0x03, 0xE8])).await;
    assert!(
        broker.ended().await,
        "no frame after its close, then its end"
    );
    broker.end().await;
    patience(PATIENCE, stopping).await.unwrap().unwrap();
    assert!(heard.messages().is_empty(), "nothing handed on");
    assert!(heard.downs().is_empty(), "no down for its own stop");
}

#[tokio::test]
async fn stops_before_its_mqtt_websocket_receives_its_connack() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (None, None));
    let heard = heard_of(&adapter);
    let starting = adapter.start(BrokerStart::default());
    let mut broker = Raw::accepted(&listener).await;

    assert_eq!(broker.binary().await[0], 0x10, "a CONNECT");
    patience(PATIENCE, adapter.stop()).await.unwrap();
    assert!(patience(PATIENCE, starting).await.unwrap().is_err());
    assert_eq!(broker.close().await, [0x03, 0xE8]);
    assert!(!adapter.is_linked());
    assert!(heard.downs().is_empty(), "no down for its own stop");

    broker.write(&close_frame_of(&[0x03, 0xE8])).await;
    broker.end().await;
    assert!(broker.ended().await, "one close, then its end");
}

#[tokio::test]
async fn sends_one_close_of_1000_over_its_mqtt_websocket_when_its_start_gets_no_connack() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (None, Some(Duration::from_millis(300))));
    let asked = Instant::now();
    let starting = adapter.start(BrokerStart::default());
    let starting = spawn(async move { (starting.await, asked.elapsed()) });
    let mut broker = Raw::accepted(&listener).await;

    assert_eq!(broker.binary().await[0], 0x10, "a CONNECT");
    assert_eq!(broker.close().await, [0x03, 0xE8], "its close of 1000");
    broker.write(&close_frame_of(&[0x03, 0xE8])).await;
    broker.end().await;
    assert!(broker.ended().await, "one close, then its end");

    let (started, elapsed) = patience(PATIENCE, starting).await.unwrap().unwrap();

    assert!(started.is_err(), "its start failed");
    assert!(
        elapsed < Duration::from_millis(800),
        "its start failed at its connect timeout, in {elapsed:?}"
    );
}

#[tokio::test]
async fn sends_one_close_of_1000_over_its_mqtt_websocket_when_it_loses_its_link_on_a_packet_it_cannot_read()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (None, None));
    let heard = heard_of(&adapter);
    let mut broker = linked_over(&adapter, &listener).await;

    // * a packet of the reserved type 0 (MQTT 5.0 §2.1.2)
    broker.write(&frame_of(&[0x00, 0x00])).await;
    assert_eq!(broker.close().await, [0x03, 0xE8], "its close of 1000");
    broker.write(&close_frame_of(&[0x03, 0xE8])).await;
    broker.end().await;
    assert!(broker.ended().await, "one close, then its end");
    until(|| !heard.downs().is_empty()).await;
    assert_eq!(heard.downs(), vec![down(false)], "its link lost once");
    adapter.stop().await;
}

// * Mosquitto's takeover, in one write: its DISCONNECT of 0x8E, its close of 1000, its FIN
#[tokio::test]
async fn answers_its_broker_s_close_behind_a_disconnect_of_0x8e_over_an_mqtt_websocket_its_link_taken_over()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (None, None));
    let heard = heard_of(&adapter);
    let mut broker = linked_over(&adapter, &listener).await;
    let mut wire = frame_of(&disconnect(0x8E));

    wire.extend_from_slice(&close_frame_of(&[0x03, 0xE8]));
    broker.write(&wire).await;
    broker.end().await;

    let mut frames = Vec::new();

    while let Some(frame) = broker.next().await {
        frames.push(frame);
    }

    assert_eq!(
        frames,
        vec![(0x8, vec![0x03, 0xE8])],
        "one close of 1000, then its end"
    );
    until(|| !heard.downs().is_empty()).await;
    rest(LATE).await;
    assert_eq!(heard.downs(), vec![down(true)], "taken over, once");
    adapter.stop().await;
}
