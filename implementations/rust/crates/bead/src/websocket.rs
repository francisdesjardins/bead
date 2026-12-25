//! The WebSocket transport (RFC 6455), a feature of the core (decision 0049): its server, which reads
//! its one head itself, judges it as spec 15.2 orders, and hands its socket to tungstenite; its
//! client, which races its host's addresses and speaks TLS under `wss`; the connection either end
//! runs; the frame meter below tungstenite on either end, and the budget and the rate a server
//! holds its messages partway to (decision 0056); and the server and client an application starts
//! from, built over them. A frame's numbers alone are always built: a broker's parcel reads them.

#[cfg(feature = "websocket")]
pub(crate) mod connection;
#[cfg(feature = "websocket")]
pub(crate) mod facade;
pub(crate) mod frame;
#[cfg(feature = "websocket")]
pub(crate) mod frame_meter;
#[cfg(feature = "websocket")]
pub(crate) mod heartbeat;
#[cfg(feature = "websocket")]
pub(crate) mod message_budget;
#[cfg(feature = "websocket")]
pub(crate) mod transport_client;
#[cfg(feature = "websocket")]
pub(crate) mod transport_server;

// what refuses a text message at either end, as the other sides word it (spec 15.1)
#[cfg(feature = "websocket")]
const TEXT_REFUSED: &str = "a WebSocket connection carries envelopes, as bytes";

// spec 15.3's range, with the router's envelope where the builder takes its limits
#[cfg(feature = "websocket")]
fn message_bytes_of(
    value: u64,
    minimum: u64,
) -> Result<u64, crate::failures::errors::ProgrammerError> {
    if !(minimum..=1_073_741_823).contains(&value) {
        return Err(crate::failures::errors::ProgrammerError::new(format!(
            "maximumMessageBytes is a whole number from {minimum} to 1073741823, not {value}"
        )));
    }
    Ok(value)
}
