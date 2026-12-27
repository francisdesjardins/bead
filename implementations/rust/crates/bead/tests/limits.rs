//! Spec 12.2's ranges and first refusal, and 15.11's whole-envelope builds.

use bead::internal::{limits_of, whole_envelope_limits_of};
use bead::testing::files;
use bead::{Credentials, JwtAlgorithm, JwtKey, RouterLimitsOptions};
use core::time::Duration;
use serde_json::Value;
use std::sync::Arc;

// spec 12.2, 15.11
#[tokio::test]
async fn plays_every_limit_case_but_those_a_row_of_the_support_matrix_excuses_this_side_from() {
    let file: Value = files::read("limits.json").expect("limits file");
    for entry in file["cases"].as_array().expect("cases") {
        if entry["differs"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["language"] == "Rust"))
        {
            continue;
        }
        if !matches!(entry["builder"].as_str(), Some("router" | "wholeEnvelope")) {
            continue;
        }
        let name = entry["name"].as_str().expect("case name");
        let given = given_of(entry);
        let whole = if entry["builder"] == "wholeEnvelope" {
            whole_envelope_limits_of(&given)
        } else {
            Ok(given)
        };
        let result = if entry["takesJwt"] == true {
            match whole {
                Ok(limits) => {
                    let mut options = bead::RouterServerOptions::default();
                    options.limits = Some(limits);
                    options.credentials = Some(jwt());
                    let transport = bead::MemoryTransportServer::new(
                        &bead::MemoryTransportServerOptions::default(),
                    )
                    .expect("memory transport");
                    match bead::RouterServer::new(Arc::new(transport), &options) {
                        Ok(router) => {
                            let held = router.limits();
                            router.dispose().await.expect("disposed");
                            Ok(held)
                        }
                        Err(reason) => Err(reason),
                    }
                }
                Err(reason) => Err(reason),
            }
        } else {
            whole.and_then(|limits| limits_of(&limits))
        };
        if entry["outcome"] == "taken" {
            let held = result.unwrap_or_else(|reason| panic!("{name}: {reason}"));
            for (key, expected) in entry["held"].as_object().expect("held") {
                let value = match key.as_str() {
                    "bufferedBytesBudget" => held.buffered_bytes_budget,
                    "chunkBytes" => held.chunk_bytes,
                    "maximumAnsweringCalls" => held.maximum_answering_calls,
                    "maximumChunkRuns" => held.maximum_chunk_runs,
                    "maximumDetailBytes" => held.maximum_detail_bytes,
                    "maximumEnvelopeBytes" => held.maximum_envelope_bytes,
                    "maximumPayloadBytes" => held.maximum_payload_bytes,
                    "maximumTransfers" => held.maximum_transfers,
                    "windowBytes" => held.window_bytes,
                    _ => panic!("unknown held limit {key}"),
                };
                assert_eq!(value, expected.as_u64().expect("held integer"), "{name}");
            }
        } else {
            let reason = result.expect_err(name).to_string();
            assert_refusal((&file, entry), &reason);
        }
    }
}

#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "the conformance fixture gives playable limits and known names"
)]
fn given_of(entry: &Value) -> RouterLimitsOptions {
    let mut given = RouterLimitsOptions::default();
    for (key, value) in entry["given"].as_object().expect("given") {
        let value = value.as_u64().expect("a playable integer");
        match key.as_str() {
            "bufferedBytesBudget" => given.buffered_bytes_budget = Some(value),
            "chunkBytes" => given.chunk_bytes = Some(value),
            "maximumAnsweringCalls" => given.maximum_answering_calls = Some(value),
            "maximumChunkRuns" => given.maximum_chunk_runs = Some(value),
            "maximumDetailBytes" => given.maximum_detail_bytes = Some(value),
            "maximumEnvelopeBytes" => given.maximum_envelope_bytes = Some(value),
            "maximumPayloadBytes" => given.maximum_payload_bytes = Some(value),
            "maximumTransfers" => given.maximum_transfers = Some(value),
            "windowBytes" => given.window_bytes = Some(value),
            "transferInactivityTimeout" => {
                given.transfer_inactivity_timeout = Some(Duration::from_millis(value));
            }
            _ => panic!("unknown limit {key}"),
        }
    }

    given
}

#[expect(clippy::expect_used, reason = "the literal JWK is an object")]
fn jwt() -> Credentials {
    let mut credentials = Credentials::default();
    credentials.audiences = vec!["bead".to_owned()];
    credentials.keys = vec![JwtKey {
        algorithm: JwtAlgorithm::Hs256,
        issuer: "https://issuer.example".to_owned(),
        jwk: serde_json::json!({"kty":"oct", "k":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"})
            .as_object()
            .expect("JWK object")
            .clone(),
    }];
    credentials
}

// whether `entry`'s side presents its JWT, for each way it is played: a client that takes a JWT and
// one that presents it are judged apart, and a server takes one alone
#[cfg(all(feature = "http", feature = "websocket", feature = "gateway"))]
fn ways_of(entry: &Value) -> &'static [bool] {
    if entry["takesJwt"] == true
        && matches!(
            entry["builder"].as_str(),
            Some("httpClient" | "webSocketClient")
        )
    {
        &[false, true]
    } else {
        &[false]
    }
}

#[cfg(all(feature = "http", feature = "websocket", feature = "gateway"))]
#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "the five facade builders play one conformance table with the same verdict"
)]
async fn plays_every_facade_case_of_the_limits_but_those_a_row_of_the_support_matrix_excuses_this_side_from()
 {
    use bead::*;
    let file: Value = files::read("limits.json").expect("limits file");
    let cases = file["cases"].as_array().expect("cases").iter();
    for (entry, &is_presented) in
        cases.flat_map(|entry| ways_of(entry).iter().map(move |way| (entry, way)))
    {
        if entry["differs"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["language"] == "Rust"))
        {
            continue;
        }
        let builder = entry["builder"].as_str().expect("builder");
        if matches!(builder, "router" | "wholeEnvelope") {
            continue;
        }
        let name = entry["name"].as_str().expect("name");
        let limits = given_of(entry);
        let credentials = (entry["takesJwt"] == true && !is_presented).then(jwt);
        let mut server = ServerOptions::default();
        server.limits = Some(limits.clone());
        server.credentials = credentials.clone();
        let mut client = ClientOptions::default();
        client.limits = Some(limits.clone());
        client.credentials = credentials;
        client.credential = is_presented.then(|| RequestCredential::Jwt("a.b.c".to_owned()));
        let beside = &entry["beside"];
        let result: Result<Option<Gauges>, ProgrammerError> = match builder {
            "httpServer" => {
                let mut transport = HttpTransportServerOptions::default();
                transport.maximum_waiting_exchanges = beside["maximumWaitingExchanges"].as_u64();
                let mut options = HttpServerOptions::default();
                options.server = Some(server);
                options.transport = Some(transport);
                match HttpServer::new(&options) {
                    Ok(facade) => {
                        let gauges = facade.transport().gauges();
                        facade.dispose().await.expect("dispose");
                        Ok(gauges)
                    }
                    Err(reason) => Err(reason),
                }
            }
            "httpClient" => {
                let mut transport = HttpTransportClientOptions::default();
                transport.exchange_timeout = beside["exchangeTimeout"]
                    .as_u64()
                    .map(Duration::from_millis);
                let mut options = HttpClientOptions::default();
                options.client = Some(client);
                options.transport = Some(transport);
                match HttpClient::new(&options) {
                    Ok(facade) => {
                        facade.dispose().await.expect("dispose");
                        Ok(None)
                    }
                    Err(reason) => Err(reason),
                }
            }
            "webSocketServer" => {
                let mut transport = WebSocketTransportServerOptions::default();
                transport.maximum_message_bytes = entry["messageBytes"].as_u64();
                transport.maximum_connections = beside["maximumConnections"].as_u64();
                let mut options = WebSocketServerOptions::default();
                options.server = Some(server);
                options.transport = Some(transport);
                match WebSocketServer::new(&options) {
                    Ok(facade) => {
                        let gauges = facade.transport().gauges();
                        facade.dispose().await.expect("dispose");
                        Ok(gauges)
                    }
                    Err(reason) => Err(reason),
                }
            }
            "webSocketClient" => {
                let mut transport = WebSocketTransportClientOptions::default();
                transport.maximum_message_bytes = entry["messageBytes"].as_u64();
                transport.heartbeat = beside["heartbeat"].as_u64().map(Duration::from_millis);
                let mut options = WebSocketClientOptions::default();
                options.client = Some(client);
                options.transport = Some(transport);
                match WebSocketClient::new(&options) {
                    Ok(facade) => {
                        facade.dispose().await.expect("dispose");
                        Ok(None)
                    }
                    Err(reason) => Err(reason),
                }
            }
            "httpGateway" => {
                let memory = MemoryTransportServer::new(&MemoryTransportServerOptions::default())
                    .expect("memory transport");
                let mut options = HttpGatewayOptions::new(memory, vec![]);
                options.limits = Some(limits);
                options.maximum_exchanges = beside["maximumExchanges"].as_u64();
                options.authorization = Some(if entry["takesJwt"] == true {
                    GatewayAuthorization::BearerJwt
                } else {
                    GatewayAuthorization::Elsewhere
                });
                match HttpGateway::new(&options) {
                    Ok(gateway) => {
                        gateway.dispose().await.expect("dispose");
                        Ok(None)
                    }
                    Err(reason) => Err(reason),
                }
            }
            _ => panic!("unknown builder {builder}"),
        };
        if entry["outcome"] == "taken" {
            let gauges = result.unwrap_or_else(|reason| panic!("{name}: {reason}"));
            if let Some(ceilings) = entry["ceilings"].as_object() {
                let gauges = gauges.expect("transport gauges");
                for (key, value) in ceilings {
                    assert_eq!(
                        gauges.ceilings.get(key.as_str()),
                        value.as_u64().as_ref(),
                        "{name}: {key}"
                    );
                }
            }
        } else {
            let reason = result.expect_err(name).to_string();
            assert_refusal((&file, entry), &reason);
        }
    }
}

#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "the conformance fixture names its refusal"
)]
fn assert_refusal((file, entry): (&Value, &Value), reason: &str) {
    let name = entry["name"].as_str().expect("name");
    if let Some(rule) = entry["rule"].as_str() {
        let words = match rule {
            "chunkWithinEnvelope" => "a chunk's envelope is an envelope at most",
            "windowOfTwoChunks" => {
                "a window holds two chunks at least, so a sender waits for no credit it is owed"
            }
            "payloadWithinBudget" => "a payload fits in the budget of the transfers received",
            "jwtFloor" => {
                "a side that takes or presents a JWT holds a chunk's envelope and an envelope of 1,024 bytes at least"
            }
            _ => panic!("unknown rule {rule}"),
        };
        assert_eq!(
            reason,
            format!("the router's limits do not hold together: {words}"),
            "{name}"
        );
    } else {
        let limit = entry["names"].as_str().expect("named limit");
        let given = |limit: &str| entry["given"].get(limit);
        let value = given(limit).unwrap_or(&Value::Null);
        let expected = match limit {
            "transferInactivityTimeout" => format!(
                "a transfer's inactivity is a duration of whole milliseconds from 1 to 2147483647, not {value} milliseconds"
            ),
            "maximumTransfers"
                if entry["builder"].as_str().is_some_and(|builder| {
                    builder == "wholeEnvelope"
                        || builder.starts_with("http") && builder != "httpGateway"
                }) =>
            {
                format!(
                    "a transport of whole envelopes carries no transfer: maximumTransfers is 0, not {value}"
                )
            }
            "maximumMessageBytes" => format!(
                "maximumMessageBytes is a whole number from {} to {}, not {}",
                given("maximumEnvelopeBytes")
                    .and_then(Value::as_u64)
                    .unwrap_or(16_778_240),
                file.pointer("/messageBytes/maximum").expect("its maximum"),
                entry["messageBytes"]
            ),
            _ => {
                let range = file["ranges"]
                    .as_array()
                    .and_then(|ranges| ranges.iter().find(|range| range["limit"] == limit))
                    .expect("its range");

                format!(
                    "{limit} is a whole number from {} to {}, not {value}",
                    range["minimum"], range["maximum"]
                )
            }
        };
        assert_eq!(reason, expected, "{name}");
    }
}
