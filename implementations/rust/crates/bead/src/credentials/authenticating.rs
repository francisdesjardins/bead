//! What authenticates a client's connection, and again before its session's end (spec 13.14): a
//! part of its router's state, in its owner's task. A call that waits is kept there, never in the
//! future its caller holds: dropping that one cancels nothing.

use core::fmt;
use core::future::Future;
use core::time::Duration;
use std::collections::BTreeMap;
use std::error::Error;
use std::sync::Arc;

use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::credentials::call_session::presented_credential_of;
use crate::debug::metrics::ProcedureSeries;
use crate::envelope::Credential;
use crate::envelope::constants::{ProtocolCode, RouterSide};
use crate::failures::errors::{CallError, ProgrammerError};
use crate::failures::failure::ProcedureAddress;
use crate::failures::failure::{Failure, FailureOrigin};
use crate::router::client::{ClientState, server_handle};
use crate::router::requester::{CoreRequest, Goes, Going, Wait};
use crate::router::types::{
    BoxFuture, RequestCredential, ResolvedRequestOptions, RouterError, RouterResult,
};
use crate::runtime::clock::Timer;
use crate::runtime::lock::locked;
use crate::transport::{caught, caught_future};

const ASK_TIMEOUT: Duration = Duration::from_secs(10);
const BEFORE_END: Duration = Duration::from_secs(300);
const BETWEEN_ASKS: Duration = Duration::from_secs(60);
const SHORTEST_WAIT: Duration = Duration::from_secs(1);

/// What a client's `access_token` is given.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct AccessTokenAsk {
    /// Whether a token kept will not do: a renewal, or one its server refused.
    pub refresh: bool,
    /// Cancelled once its connection is gone, or ten seconds passed.
    pub signal: CancellationToken,
}

type Given = Result<Option<String>, Box<dyn Error + Send + Sync>>;

/// Gives the access token a client authenticates with; none, and its connection stays anonymous.
#[derive(Clone)]
pub struct AccessTokenProvider(Arc<dyn Fn(AccessTokenAsk) -> BoxFuture<Given> + Send + Sync>);

impl AccessTokenProvider {
    /// The provider `give` is.
    pub fn new<F, A, T>(give: F) -> Self
    where
        F: Fn(AccessTokenAsk) -> A + Send + Sync + 'static,
        A: Future<Output = Result<T, Box<dyn Error + Send + Sync>>> + Send + 'static,
        T: Into<Option<String>>,
    {
        Self(Arc::new(move |ask| {
            let given = give(ask);

            Box::pin(async move { given.await.map(Into::into) })
        }))
    }
}

impl fmt::Debug for AccessTokenProvider {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccessTokenProvider")
            .finish_non_exhaustive()
    }
}

/// How a call that gives no credential stands as it is made.
pub(crate) enum Standing {
    /// It goes in this turn, with what it presents.
    Goes(Option<Credential>),
    /// It fails before it goes.
    Fails(CallError),
    /// It waits for its connection to authenticate.
    Waits,
}

struct Waiting {
    go: Goes<ClientState>,
    until: Option<Duration>,
    timer: Option<Arc<dyn Timer>>,
    // dropped as the call leaves, which ends the watch of its signal
    _watched: oneshot::Sender<()>,
}

// the authentication under way: its number, its signal and its bound
struct Running {
    bound: Option<Arc<dyn Timer>>,
    run: u64,
    signal: CancellationToken,
}

pub(crate) struct Authenticating {
    provider: AccessTokenProvider,
    // this connection's: cancelled as it goes, another drawn for the next
    gone: CancellationToken,
    is_anonymous: bool,
    has_authenticated: bool,
    ends_at: Option<Duration>,
    in_force: Option<String>,
    // what every call that would wait fails with, once its server said it takes no access token
    unsupported: Option<CallError>,
    timer: Option<Arc<dyn Timer>>,
    // the one under way
    running: Option<Running>,
    // ! the provider's last ask not settled yet, and the one that waits for it: one at a time, a
    // connection's end among them (15.2)
    asking: Option<u64>,
    queued: Option<(u64, AccessTokenAsk)>,
    // whether the provider's kept token will not do, which outlives a connection
    is_stale: bool,
    // when a call's ask was last told so, since an authentication was taken
    told_at: Option<Duration>,
    series: Option<ProcedureSeries>,
    waiting: BTreeMap<u64, Waiting>,
    drawn: u64,
}

impl Authenticating {
    pub(crate) fn new(provider: AccessTokenProvider, series: Option<ProcedureSeries>) -> Self {
        Self {
            provider,
            gone: CancellationToken::new(),
            is_anonymous: false,
            has_authenticated: false,
            ends_at: None,
            in_force: None,
            unsupported: None,
            asking: None,
            queued: None,
            timer: None,
            running: None,
            is_stale: false,
            told_at: None,
            series,
            waiting: BTreeMap::new(),
            drawn: 0,
        }
    }

    fn draw(&mut self) -> u64 {
        self.drawn = self.drawn.wrapping_add(1);
        self.drawn
    }
}

fn is_held(state: &mut ClientState) -> bool {
    let now = state.core.now();

    of(state).ends_at.is_some_and(|end| now < end)
}

#[expect(
    clippy::expect_used,
    reason = "a prototype: only a client given a provider comes here"
)]
fn of(state: &mut ClientState) -> &mut Authenticating {
    state.authenticating.as_mut().expect("a provider")
}

// what a call presents once its connection authenticated: its session, or none on one that stays
// anonymous. ! Its session known no more, the call fails: it never runs in none in silence
fn presenting_of(state: &mut ClientState) -> Result<Option<Credential>, CallError> {
    if of(state).is_anonymous {
        return Ok(None);
    }

    let token = *locked(&state.session_token);

    presented_credential_of(
        Some(&RequestCredential::Opaque),
        (RouterSide::Client, token.as_ref()),
    )
    .map(|presented| presented.credential)
}

/// How a call that gives no credential stands now (spec 13.14).
pub(crate) fn standing_of(state: &mut ClientState) -> Standing {
    let (is_open, is_secure) = state
        .transport
        .upgrade()
        .map_or((false, false), |transport| {
            (transport.is_open(), transport.is_secure())
        });

    // its transport tells what a call over it fails with
    if state.core.disposed || !is_open {
        return Standing::Goes(None);
    }

    if let Some(unsupported) = of(state).unsupported.clone() {
        return Standing::Fails(unsupported);
    }

    if of(state).is_anonymous || is_held(state) {
        return presenting_of(state).map_or_else(Standing::Fails, Standing::Goes);
    }

    if is_secure {
        Standing::Waits
    } else {
        Standing::Fails(CallError::Failure(
            Failure::protocol(ProtocolCode::DESTINATION_UNREACHABLE, RouterSide::Client).saying(
                "its transport leaves the machine in the clear, which a bearer credential never crosses",
            ),
        ))
    }
}

/// A call that waits for its connection to authenticate, within its own timeout and its own signal,
/// and goes once.
pub(crate) fn wait(
    state: &mut ClientState,
    Wait {
        go,
        signal,
        timeout,
    }: Wait<ClientState>,
) {
    let id = of(state).draw();
    let is_bounded = timeout != crate::NEVER;
    let until = is_bounded.then(|| state.core.now().saturating_add(timeout));
    let timer = if is_bounded {
        match state.core.after(timeout, move |state: &mut ClientState| {
            leave(state, (id, CallError::TimedOut(timeout)));
        }) {
            Ok(timer) => Some(timer),
            Err(error) => return go(state, Err(CallError::Refused(error))),
        }
    } else {
        None
    };
    let (watched, ended) = oneshot::channel::<()>();

    if let Some(signal) = signal {
        let owner = state.core.owner.clone();

        state.core.owner.cover(async move {
            if signal.run_until_cancelled(ended).await.is_none() {
                owner.offer(Box::new(move |state: &mut ClientState| {
                    leave(state, (id, CallError::Cancelled(None)));
                }));
            }
        });
    }

    of(state).waiting.insert(
        id,
        Waiting {
            go,
            until,
            timer,
            _watched: watched,
        },
    );

    if of(state).running.is_none() {
        let refresh = refreshes(state);

        start(state, refresh);
    }
}

// whether a call's ask is told that a kept token will not do: ! once a minute at most, or each call
// would have the issuer give a token its server refuses again (spec 13.14, item 6)
fn refreshes(state: &mut ClientState) -> bool {
    let now = state.core.now();
    let authenticating = of(state);

    if !(authenticating.is_stale || authenticating.has_authenticated)
        || authenticating
            .told_at
            .is_some_and(|told| now < told.saturating_add(BETWEEN_ASKS))
    {
        return false;
    }

    authenticating.told_at = Some(now);

    true
}

// a call whose own bound ended its wait: the authentication goes on for the others
fn leave(state: &mut ClientState, (id, reason): (u64, CallError)) {
    if let Some(waiting) = of(state).waiting.remove(&id) {
        if let Some(timer) = &waiting.timer {
            timer.cancel();
        }

        (waiting.go)(state, Err(reason));
    }
}

fn settle(state: &mut ClientState, outcome: &Result<(), CallError>) {
    let outcome = outcome.clone().and_then(|()| presenting_of(state));
    let now = state.core.now();

    for (_, waiting) in core::mem::take(&mut of(state).waiting) {
        if let Some(timer) = &waiting.timer {
            timer.cancel();
        }

        let timeout = waiting.until.map_or(crate::NEVER, |until| {
            until.saturating_sub(now).max(Duration::from_millis(1))
        });

        (waiting.go)(
            state,
            outcome.clone().map(|credential| Going {
                credential,
                timeout,
            }),
        );
    }
}

fn start(state: &mut ClientState, refresh: bool) {
    if of(state).running.is_some() {
        return;
    }

    let run = of(state).draw();
    let signal = of(state).gone.child_token();
    let bound = state
        .core
        .after(ASK_TIMEOUT, move |state: &mut ClientState| {
            if refresh && is_running(state, run) && of(state).asking.is_some() {
                of(state).told_at = None;
            }

            finish(state, (run, Err(CallError::TimedOut(ASK_TIMEOUT))));
        });
    let bound = match bound {
        Ok(bound) => Some(bound),
        Err(error) => {
            state.report_error(&RouterError::Other(Arc::new(error)));
            None
        }
    };
    let ask = AccessTokenAsk {
        refresh,
        signal: signal.clone(),
    };

    of(state).running = Some(Running { bound, run, signal });

    if of(state).asking.is_some() {
        of(state).queued = Some((run, ask));
    } else {
        give(state, (run, ask));
    }
}

// asks the provider, in a task of its own. ! Its future is run to its end, its signal cancelled as
// its ask ends: dropped, a refresh token its issuer already replaced would be lost with the answer
// that carried the new one (RFC 9700 section 4.14.2)
fn give(state: &mut ClientState, (run, ask): (u64, AccessTokenAsk)) {
    of(state).asking = Some(run);

    let provider = of(state).provider.clone();
    let owner = state.core.owner.clone();
    let refresh = ask.refresh;

    state.core.owner.cover(async move {
        let given = match caught(("access_token", || (provider.0)(ask))) {
            Ok(giving) => caught_future(("access_token", giving))
                .await
                .unwrap_or_else(|panicked| Err(Box::new(panicked))),
            Err(panicked) => Err(Box::new(panicked).into()),
        };

        owner.offer(Box::new(move |state: &mut ClientState| {
            of(state).asking = None;

            // ! an ask told so that gave nothing is not counted (spec 13.14, item 6)
            if refresh && given.is_err() && is_running(state, run) {
                of(state).told_at = None;
            }

            asked(state, (run, given));

            // the ask that waited for this one, while its own bound holds
            if of(state).asking.is_none()
                && let Some((run, ask)) = of(state).queued.take()
                && is_running(state, run)
            {
                give(state, (run, ask));
            }
        }));
    });
}

fn is_running(state: &mut ClientState, run: u64) -> bool {
    of(state)
        .running
        .as_ref()
        .is_some_and(|running| running.run == run)
}

fn asked(state: &mut ClientState, (run, given): (u64, Given)) {
    if !is_running(state, run) {
        return;
    }

    let token = match given {
        Ok(token) => token.unwrap_or_default(),
        Err(reason) => return finish(state, (run, Err(CallError::Other(Arc::from(reason))))),
    };

    if token.is_empty() {
        if of(state).has_authenticated {
            return lose(
                state,
                &CallError::Disconnected(
                    "access_token gives no token any more: its connection was let go".to_owned(),
                ),
            );
        }

        of(state).is_anonymous = true;

        return finish(state, (run, Ok(())));
    }

    if !crate::envelope::authenticate::is_access_token(&token) {
        return finish(
            state,
            (
                run,
                Err(CallError::Refused(ProgrammerError::new(
                    "access_token gave what is no bearer token (RFC 6750 section 2.1)",
                ))),
            ),
        );
    }

    // * the token in force: its server holds it already, and a fresher one is asked for later
    if is_held(state) && of(state).in_force.as_ref() == Some(&token) {
        arm_again(state);

        return finish(state, (run, Ok(())));
    }

    // ! the end is counted from here: from the answer's arrival, a call would believe the session
    // alive for the time the answer took back
    let asked_at = state.core.now();
    let token_of_run = of(state)
        .running
        .as_ref()
        .map(|running| running.signal.clone());
    let signal = token_of_run.map(|signal| state.core.disposal.watch((&signal, &server_handle())));
    let deferral = state.core.deferral.clone();
    let series = of(state).series.clone();

    crate::router::requester::request(
        state,
        (
            crate::envelope::authenticate::authentication_of(&token),
            CoreRequest {
                connection_handle: server_handle(),
                credential: None,
                on_drawn: None,
                on_call_id: None,
                on_sent: None,
                opens_subscription: false,
                paced: false,
                options: ResolvedRequestOptions::new(crate::NEVER),
                procedure: ProcedureAddress {
                    service_id: 0,
                    procedure_id: 1,
                },
                maximum_payload_bytes: Some(65_535),
                refusal: None,
                series,
                signal,
                transport_credential: None,
                waits: None,
            },
            Box::new(move |outcome: Result<RouterResult, CallError>| {
                deferral.offer(Box::new(move |state: &mut ClientState| {
                    answered(
                        state,
                        Answered {
                            asked_at,
                            outcome,
                            run,
                            token,
                        },
                    );
                }));
            }),
        ),
    );
}

/// Whether its server itself refused with `code`, never a destination behind a relay.
pub(crate) fn is_servers(reason: &CallError, code: ProtocolCode) -> bool {
    matches!(reason, CallError::Failure(failure)
        if failure.origin() != FailureOrigin::Local && failure.relays() == 0 && failure.is_protocol_code(&[code]))
}

// what an authentication sent came to
struct Answered {
    asked_at: Duration,
    outcome: Result<RouterResult, CallError>,
    run: u64,
    token: String,
}

fn answered(
    state: &mut ClientState,
    Answered {
        asked_at,
        outcome,
        run,
        token,
    }: Answered,
) {
    if !is_running(state, run) {
        return;
    }

    let result = match outcome {
        Ok(result) => result,
        Err(reason) => {
            if is_servers(&reason, ProtocolCode::SERVICE_UNKNOWN) {
                let unsupported = CallError::Failure(
                    Failure::protocol(ProtocolCode::SERVICE_UNKNOWN, RouterSide::Client)
                        .saying("its server takes no access token")
                        .caused_by(Arc::new(reason)),
                );

                of(state).unsupported = Some(unsupported.clone());

                return finish(state, (run, Err(unsupported)));
            }

            if is_servers(&reason, ProtocolCode::SESSION_REQUIRED) {
                of(state).is_stale = true;
            }

            if of(state).has_authenticated && is_servers(&reason, ProtocolCode::ACCESS_DENIED) {
                return lose(state, &reason);
            }

            return finish(state, (run, Err(reason)));
        }
    };
    let Some(left) = crate::envelope::authenticate::time_left_of(result.payload.as_ref()) else {
        return finish(
            state,
            (
                run,
                Err(CallError::Refused(ProgrammerError::new(
                    "an authentication was answered what is no time left",
                ))),
            ),
        );
    };
    let authenticating = of(state);

    authenticating.has_authenticated = true;
    authenticating.is_stale = false;
    authenticating.told_at = None;
    authenticating.in_force = Some(token);
    authenticating.ends_at = Some(asked_at.saturating_add(left));
    arm(state, left.saturating_sub(BEFORE_END).max(half_of(left)));
    finish(state, (run, Ok(())));
}

fn finish(state: &mut ClientState, (run, outcome): (u64, Result<(), CallError>)) {
    if !is_running(state, run) {
        return;
    }

    if let Some(Running { bound, signal, .. }) = of(state).running.take() {
        signal.cancel();

        if let Some(bound) = bound {
            bound.cancel();
        }
    }

    if let Err(reason) = &outcome {
        state.report_error(&reported(reason));

        // while a session holds, its connection stays, and the ask is made again
        if is_held(state) {
            arm_again(state);
        }
    }

    settle(state, &outcome);
}

fn reported(reason: &CallError) -> RouterError {
    if let CallError::Failure(failure) = reason {
        RouterError::Failure(failure.clone())
    } else {
        RouterError::Other(Arc::new(ProgrammerError::new(reason.to_string())))
    }
}

// lets the connection go, told here: past it, its end is told by its transport alone
fn lose(state: &mut ClientState, reason: &CallError) {
    // ! as it is told: a signal that ends from now on, by a listener say, ends none of its calls
    let ended = state.core.disposal.ended_on(&server_handle());

    state.core.ended_first.clone_from(&ended);
    state.report_error(&reported(reason));
    end(state, reason);
    state.on_close(("the connection closed before the answer", ended));

    if let Some(transport) = state.transport.upgrade() {
        let options = crate::transport::TransportClientDisconnectOptions {
            is_clean: Some(false),
            ..crate::transport::TransportClientDisconnectOptions::default()
        };

        if let Ok(closing) = transport.disconnect(&options) {
            state.core.owner.cover(closing);
        }
    }
}

fn half_of(left: Duration) -> Duration {
    left.checked_div(2).unwrap_or(left)
}

fn arm_again(state: &mut ClientState) {
    let now = state.core.now();
    let left = of(state)
        .ends_at
        .map_or(Duration::ZERO, |end| end.saturating_sub(now));

    arm(state, BETWEEN_ASKS.min(half_of(left)));
}

fn arm(state: &mut ClientState, wait: Duration) {
    if let Some(timer) = of(state).timer.take() {
        timer.cancel();
    }

    let delay = wait.max(SHORTEST_WAIT);
    let due = state.core.now().saturating_add(delay);
    if of(state).ends_at.is_none_or(|end| due >= end) {
        return;
    }

    match state.core.after(delay, |state: &mut ClientState| {
        if is_held(state) {
            start(state, true);
        }
    }) {
        Ok(timer) => of(state).timer = Some(timer),
        Err(error) => state.report_error(&RouterError::Other(Arc::new(error))),
    }
}

/// Its server refused, or ended, the session its calls present.
pub(crate) fn ended(state: &mut ClientState) {
    if let Some(authenticating) = &mut state.authenticating {
        authenticating.ends_at = None;
    }
}

/// Its connection is gone, or replaced: the next starts from nothing, and what waits fails.
pub(crate) fn end(state: &mut ClientState, reason: &CallError) {
    if state.authenticating.is_none() {
        return;
    }

    let authenticating = of(state);

    authenticating.gone.cancel();
    authenticating.gone = CancellationToken::new();
    authenticating.is_anonymous = false;
    authenticating.has_authenticated = false;
    authenticating.ends_at = None;
    authenticating.in_force = None;
    authenticating.unsupported = None;

    let timers = [
        authenticating.timer.take(),
        authenticating
            .running
            .take()
            .and_then(|running| running.bound),
    ];

    for timer in timers.into_iter().flatten() {
        timer.cancel();
    }

    settle(state, &Err(reason.clone()));
}
