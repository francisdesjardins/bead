//! What a transport over a socket does alike, whatever its protocol (decisions 0049, 0050): how a
//! server binds `localhost`, the bounds it holds a socket to, and how it closes a socket in stages;
//! how a client races a name's addresses and dials its socket, the TLS either end speaks, and what
//! hands a client the credential its link carries. The target a connect names, the host and the path of
//! a URL and whether a transport is secure are read here too, by hand and never by a URL parser, and
//! always built: the fuzz targets and the conformance players reach them through `bead::internal`.

pub mod connect_target;
#[cfg(any(feature = "websocket", feature = "mqtt"))]
pub(crate) mod credential;
#[cfg(any(feature = "websocket", feature = "mqtt"))]
pub(crate) mod dial;
#[cfg(any(feature = "websocket", feature = "http"))]
pub(crate) mod linger;
#[cfg(any(feature = "websocket", feature = "http"))]
pub(crate) mod listening;
#[cfg(any(feature = "websocket", feature = "http"))]
pub(crate) mod loopbacks;
#[cfg(any(feature = "websocket", feature = "http", feature = "mqtt"))]
pub(crate) mod racing;
#[cfg(all(
    any(test, feature = "testing"),
    any(feature = "websocket", feature = "http", feature = "mqtt")
))]
pub(crate) mod resettable;
pub mod security;
#[cfg(any(feature = "websocket", feature = "http"))]
pub(crate) mod target;
#[cfg(any(feature = "websocket", feature = "http"))]
pub(crate) mod timing;
#[cfg(any(feature = "websocket", feature = "http", feature = "mqtt"))]
pub(crate) mod tls;
pub mod url_host;
pub mod url_path;
