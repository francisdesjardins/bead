//! A connection authenticated by an access token and the session it keeps (spec 13.13).

use std::sync::Arc;

use crate::credentials::session_token::SessionToken;
use crate::envelope::constants::ProtocolCode;
use crate::failures::failure::Failure;
use crate::router::server::{Kept, ServerState, bring, end_kept, time, wall_milliseconds};
use crate::router::types::{CallSession, ConnectionHandle, PresentedSession};
use crate::runtime::ordered::Ordered;

// what a connection authenticated with last, and the token its session is announced under
#[derive(Debug)]
pub(crate) struct Authenticated {
    pub(crate) presented: PresentedSession,
    pub(crate) token: SessionToken,
    pub(crate) is_ended: bool,
}

// the session `handle` authenticated, while it holds: its end read on the wall clock
pub(crate) fn authenticated_of<'state>(
    state: &'state ServerState,
    handle: &ConnectionHandle,
) -> Option<&'state Authenticated> {
    let held = state.authenticated.get(handle)?;

    (!held.is_ended
        && held
            .presented
            .own_end
            .is_none_or(|end| end > wall_milliseconds(state)))
    .then_some(held)
}

// the session a token opened, and the number of the request that gave it
pub(crate) struct Verified {
    pub(crate) number: u64,
    pub(crate) session: CallSession,
}

// an authentication verified: its session its connection's, and the milliseconds it has left, or
// why it is refused
pub(crate) fn authenticate(
    state: &mut ServerState,
    (handle, Verified { number, session }): (&ConnectionHandle, Verified),
) -> Result<[u8; 4], (Failure, &'static str)> {
    let mut presented = PresentedSession {
        own_end: session.end,
        session: Arc::new(session),
        number,
        is_authentication: true,
        learned_sub: None,
    };
    let before = state.authenticated.get(handle).map(|held| {
        (
            held.presented.is_same_person(&presented),
            held.presented.number,
        )
    });

    // ! one connection, one person, for as long as it lasts (spec 13.13)
    if before.is_some_and(|(is_same, _)| !is_same) {
        return Err((
            state
                .core
                .failure(ProtocolCode::ACCESS_DENIED)
                .saying("the connection is authenticated as another".to_owned()),
            "identifier",
        ));
    }

    if before.is_none()
        && crate::server::sessions_of(state)
            .is_some_and(|sessions| sessions.token_of(handle).is_some())
    {
        return Err((
            state
                .core
                .failure(ProtocolCode::ACCESS_DENIED)
                .saying("the connection has a session its application gave it".to_owned()),
            "session",
        ));
    }

    // ! the first `sub` stays: a token that gives none would let the next name anyone (spec 13.13)
    presented.learned_sub = state
        .authenticated
        .get(handle)
        .and_then(|held| held.presented.sub())
        .or_else(|| presented.sub())
        .map(Arc::from);

    if before.is_some_and(|(_, held)| held > number) {
        if let Some(held) = state.authenticated.get_mut(handle) {
            held.presented
                .learned_sub
                .clone_from(&presented.learned_sub);
        }

        bring(state, (handle, &presented));
    } else {
        // ! a session past its end, its timer not come yet, ends first with what it holds (spec 13.13)
        if authenticated_of(state, handle).is_none() {
            end_kept(state, (handle, ""));
        }

        let token = match authenticated_of(state, handle).map(|held| held.token) {
            Some(token) => token,
            None => SessionToken::draw(|drawn| {
                state
                    .authenticated
                    .values()
                    .any(|held| held.token == *drawn)
            })
            .map_err(|_undrawn| (state.core.failure(ProtocolCode::PROCEDURE_FAILED), "token"))?,
        };
        state.authenticated.insert(
            Arc::clone(handle),
            Authenticated {
                presented: presented.clone(),
                token,
                is_ended: false,
            },
        );
        keep_authenticated(state, (handle, &presented));
    }

    let now = wall_milliseconds(state);
    let end = authenticated_of(state, handle)
        .and_then(|held| held.presented.own_end)
        .unwrap_or(now);

    Ok(crate::envelope::authenticate::time_left_bytes_of(end, now))
}

// ! kept and timed from the turn it is taken, whatever its connection subscribed
fn keep_authenticated(
    state: &mut ServerState,
    (handle, presented): (&ConnectionHandle, &PresentedSession),
) {
    let key = presented.key();

    if state
        .kept
        .get(handle)
        .is_some_and(|sessions| sessions.contains_key(&key))
    {
        return bring(state, (handle, presented));
    }

    if authenticated_of(state, handle).is_none() {
        return;
    }

    let id = state.core.draw_id();

    if let Some(sessions) = state
        .kept
        .entry_or_insert_with(Arc::clone(handle), Ordered::new)
    {
        sessions.insert(
            key.clone(),
            Kept {
                id,
                calls: Vec::new(),
                presented: presented.clone(),
                timer: None,
                timing: 0,
            },
        );
    }

    time(state, ((handle, &key), presented.own_end));
}
