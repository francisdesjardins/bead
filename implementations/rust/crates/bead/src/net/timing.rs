//! A timer of a socket transport's client, as a wait its attempt polls beside what it opens.

use core::time::Duration;
use std::sync::Arc;

use tokio::sync::oneshot;

use crate::failures::errors::ProgrammerError;
use crate::runtime::clock::{Schedule, SharedClock, Timer};
use crate::runtime::duration::NEVER;

/// A timer armed, and its wait.
pub(crate) type Armed = (Arc<dyn Timer>, oneshot::Receiver<()>);

/// A timer of `timeout` on `clock`, its wait to poll, `fired` called before it wakes: none for
/// [`NEVER`].
///
/// # Errors
///
/// What its clock refused.
pub(crate) fn timer_of<F: FnOnce() + Send + 'static>(
    (clock, timeout): (&SharedClock, Duration),
    fired: F,
) -> Result<Option<Armed>, ProgrammerError> {
    if timeout == NEVER {
        return Ok(None);
    }

    let (woken, wait) = oneshot::channel::<()>();
    let mut woken = Some((woken, fired));
    let timer = clock.arm(
        Schedule::Once(timeout),
        Box::new(move || {
            if let Some((woken, fired)) = woken.take() {
                fired();
                woken.send(()).ok();
            }
        }),
    )?;

    Ok(Some((timer, wait)))
}
