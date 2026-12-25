//! What the platform and the language leave to the core: the clock and the durations, the tasks it
//! spawns and the one owner of a router's state, and the small tools every other module shares.

pub(crate) mod base64url;
pub(crate) mod clock;
pub(crate) mod duration;
pub(crate) mod lock;
pub(crate) mod ordered;
pub(crate) mod owner;
pub(crate) mod platform;
