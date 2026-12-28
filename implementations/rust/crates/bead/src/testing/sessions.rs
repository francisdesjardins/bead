//! What tests of a server's sessions share: an arming that refuses every timer, for sessions whose
//! timeouts are NEVER, and what a call presented for a credential's session.

use core::time::Duration;
use std::sync::Arc;

use crate::credentials::session_manager::{Arming, Inactivity};
use crate::router::types::{CallSession, ConnectionHandle, PresentedSession, SessionIdentifier};
use crate::runtime::clock::Timer;

pub(crate) struct NeverArming;

impl Arming for NeverArming {
    fn arm(
        &self,
        _due: Duration,
        _timer: (Inactivity, ConnectionHandle),
    ) -> Result<Arc<dyn Timer>, crate::failures::errors::ProgrammerError> {
        panic!("sessions with NEVER timeouts arm no timer")
    }
}

/// What a call presented for the session `identifier` names, its credential ending at `end` and its
/// data `opening`, its request the first its router took.
pub(crate) fn presented(identifier: SessionIdentifier, end: Option<i64>) -> PresentedSession {
    PresentedSession {
        is_authentication: false,
        learned_sub: None,
        session: Arc::new(CallSession {
            data: Some(serde_json::json!("opening")),
            end,
            identifier: Some(identifier),
        }),
        own_end: end,
        number: 1,
    }
}
