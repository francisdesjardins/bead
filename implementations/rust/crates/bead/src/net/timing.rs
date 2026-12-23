//! A timer of a socket transport's client, as a wait its attempt polls beside what it opens.

use core::time::Duration;
use std::sync::Arc;

use tokio::sync::oneshot;

use crate::clock::{Schedule, SharedClock, Timer};
use crate::duration::NEVER;

/// A timer armed, and its wait.
pub(crate) type Armed = (Arc<dyn Timer>, oneshot::Receiver<()>);

/// A timer of `timeout` on `clock`, its wait to poll: none for [`NEVER`], nor where the clock arms
/// none.
pub(crate) fn timer_of(clock: &SharedClock, timeout: Duration) -> Option<Armed> {
    if timeout == NEVER {
        return None;
    }

    let (woken, wait) = oneshot::channel::<()>();
    let mut woken = Some(woken);

    clock
        .arm(
            Schedule::Once(timeout),
            Box::new(move || {
                if let Some(woken) = woken.take() {
                    woken.send(()).ok();
                }
            }),
        )
        .ok()
        .map(|timer| (timer, wait))
}
