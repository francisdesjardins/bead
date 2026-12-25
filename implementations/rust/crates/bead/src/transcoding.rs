//! HTTP/JSON transcoding's parts that hold no socket (spec/transcoding.md, decisions 0037 and
//! 0052): `http.proto`'s templates parsed and matched, a gateway's route table, the problems it
//! answers a failure with, the events a stream's call writes, and the seam, [`MessageForm`], through
//! which a message's JSON form is read and written by a codec of its own, as `bead_protobuf`'s
//! `JsonForm` writes a `proto` message's. No dependency of their own, so they build for
//! `wasm32-unknown-unknown` as the core does.
//!
//! Beside them, under the feature `gateway`, the HTTP/JSON gateway, on its own listener or mounted on
//! its application's own server, and its caller, which calls a gateway's default routes.

pub(crate) mod events;
pub(crate) mod form;
#[cfg(feature = "gateway")]
pub(crate) mod http_caller;
#[cfg(feature = "gateway")]
pub(crate) mod http_gateway;
pub(crate) mod problems;
pub(crate) mod routes;
pub(crate) mod templates;
