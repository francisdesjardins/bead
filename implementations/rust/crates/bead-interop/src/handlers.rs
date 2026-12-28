//! The interop service's resolvers, as Bead's Rust side answers them: what a client of any side
//! calls, and what `spec/conversations.json` plays against. Only the resolvers, the hook and the
//! rules of `checked` are written here, judged through `bead_protobuf`'s validators' runtime as
//! beadc's generated rules are.

use core::time::Duration;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use bead::internal::{hold_finite, session_key_of};
use bead::{
    AdmissionHook, BoxFuture, CallSession, Client, ClientTransport, CommandOptions,
    ConnectionHandle, Descriptor, DescriptorInit, DestinationOptions, DestinationRegistration,
    Failure, JsonCodec, NotifyOptions, ProgrammerError, ProtocolCode, RelayTarget, RequestProps,
    RequestResolverDependencies, ResolverCallback, ResolverError, Response, RouterSide, Schedule,
    Server, ServiceProcedure, ServiceServer, ServiceServerOptions, SessionIdentifier, request_of,
};
use bead_protobuf::{RuleValue, ViolationRule, ViolationSink, code_point_length, validator_of};
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;

#[cfg(test)]
#[path = "handlers/tests.rs"]
mod tests;

use crate::generated::services::{InteropFailures, InteropProcedures};

const QUESTION: &str = "What time is it where you are?";
const CLOCK_MILLISECONDS: u64 = 10_000;

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// ── checked's rules ──────────────────────────────────────────────────────────────────────────

// the rules of `checked`, as spec/interop-service.json states them: 50 names at most, each of 1 to
// 3 characters, counted as code points, each rule a site as beadc writes one
const NAMES_REQUIRED: ViolationRule = ViolationRule {
    rule_id: "required",
    message: "value is required",
    bounds: None,
    for_key: false,
};
const NAMES_MAX_ITEMS: ViolationRule = ViolationRule {
    rule_id: "repeated.max_items",
    message: "must contain no more than 50 item(s)",
    bounds: Some(r#"{"max_items":"50"}"#),
    for_key: false,
};
const NAME_MIN_LEN: ViolationRule = ViolationRule {
    rule_id: "string.min_len",
    message: "must be at least 1 characters",
    bounds: Some(r#"{"min_len":"1"}"#),
    for_key: false,
};
const NAME_MAX_LEN: ViolationRule = ViolationRule {
    rule_id: "string.max_len",
    message: "must be at most 3 characters",
    bounds: Some(r#"{"max_len":"3"}"#),
    for_key: false,
};

fn names_of(request: &Value) -> Option<Vec<String>> {
    request
        .get("names")?
        .as_array()?
        .iter()
        .map(|name| name.as_str().map(str::to_owned))
        .collect()
}

// `checked`'s rules, judged of `request` into `sink` in spec 18.5's order: `true` where the
// judging stopped
fn rules_of_checked(request: &Value, sink: &mut dyn ViolationSink) -> bool {
    sink.enter("names");

    let Some(names) = names_of(request) else {
        return sink.add(&NAMES_REQUIRED, RuleValue::Absent);
    };

    if names.len() > 50 && sink.add(&NAMES_MAX_ITEMS, RuleValue::Items(&names)) {
        return true;
    }

    sink.leave();

    for (index, name) in names.iter().enumerate() {
        let length = code_point_length(name);

        sink.enter_index("names", index);

        if length < 1 && sink.add(&NAME_MIN_LEN, RuleValue::Text(name)) {
            return true;
        }

        if length > 3 && sink.add(&NAME_MAX_LEN, RuleValue::Text(name)) {
            return true;
        }

        sink.leave();
    }

    false
}

/// Whether a session names `role`: the name `login` gave, or one of its claims' `roles`.
fn names_role(session: Option<&CallSession>, role: &str) -> bool {
    let Some(data) = session.and_then(|session| session.data.as_ref()) else {
        return false;
    };

    data.as_str() == Some(role)
        || data
            .get("roles")
            .and_then(Value::as_array)
            .is_some_and(|roles| roles.iter().any(|named| named.as_str() == Some(role)))
}

// ── The resolvers ────────────────────────────────────────────────────────────────────────────

// a tick held, until the ticks of its session on its connection notified it enough
struct Hold {
    remaining: f64,
    released: oneshot::Sender<()>,
    answered: oneshot::Receiver<()>,
}

// what the interop service keeps between its calls
struct Kept {
    cancellations: Mutex<BTreeMap<ConnectionHandle, u64>>,
    // by destination, its registration and the connection that registered it, in the order
    // registered
    destinations: Mutex<Vec<(u32, ConnectionHandle, DestinationRegistration)>>,
    // by connection and session, the ticks answers held, in the order they came
    holds: Mutex<BTreeMap<String, Vec<Hold>>>,
}

type Props = RequestProps<Value>;
type Answer = Response<JsonCodec>;

fn callback_of<
    F: Fn(Props, Answer) -> BoxFuture<Result<(), ResolverError>> + Send + Sync + 'static,
>(
    callback: F,
) -> ResolverCallback<JsonCodec, JsonCodec> {
    Arc::new(callback)
}

// the longest string whose JSON answer, n + 2 bytes, a server's maximumPayloadBytes takes by
// default, 16,777,216 (spec 12.2)
const MOST_LETTERS: u64 = 16_777_214;

// the whole double from 0 to 2⁵³ − 1 it is given, as a u64
#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a whole double from 0 to 2⁵³ − 1 is a u64 exactly"
)]
const fn whole_of(value: f64) -> u64 {
    value as u64
}

// a duration in milliseconds, held as spec 1.4 holds one: a number from 1 to 2³¹ − 1 as given,
// rounded once to the nearest whole millisecond, a half up
fn held_of(name: &str, given: &Value) -> Result<Duration, ProgrammerError> {
    let milliseconds = given
        .as_f64()
        .filter(|milliseconds| (1.0..=2_147_483_647.0).contains(milliseconds))
        .ok_or_else(|| {
            ProgrammerError::new(format!(
                "{name} is a number of milliseconds from 1 to 2147483647, not {given}"
            ))
        })?;

    // f64::round takes a half away from zero, up for a number from 1
    hold_finite(name, Duration::from_millis(whole_of(milliseconds.round())))
}

fn duration_of(name: &str, given: Option<&Value>) -> Result<Option<Duration>, ProgrammerError> {
    given.map(|given| held_of(name, given)).transpose()
}

// the destination `register` names: an integer from 1 to 2³² − 1, however its JSON writes it
fn destination_of(payload: &Value) -> Result<u32, ProgrammerError> {
    let given = payload.get("destination").unwrap_or(&Value::Null);

    given
        .as_u64()
        .and_then(|given| u32::try_from(given).ok())
        .filter(|given| *given > 0)
        .ok_or_else(|| {
            ProgrammerError::new(format!(
                "destination is an integer from 1 to 4294967295, not {given}"
            ))
        })
}

// the audience `register` gives, a string, none when not given
fn audience_of(payload: &Value) -> Result<Option<String>, ProgrammerError> {
    payload
        .get("audience")
        .map(|given| {
            given
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| ProgrammerError::new(format!("audience is a string, not {given}")))
        })
        .transpose()
}

// `slow`'s pause, which it requires
fn pause_of(payload: &Value) -> Result<Duration, ProgrammerError> {
    let given = payload.get("milliseconds").ok_or_else(|| {
        ProgrammerError::new("milliseconds is a number of milliseconds, and required")
    })?;

    held_of("milliseconds", given)
}

// a length of at most MOST_LETTERS, its bytes reserved fallibly before they are filled
fn bytes_of(length: u64) -> Result<String, ResolverError> {
    if length > MOST_LETTERS {
        return Err(ResolverError::other(format!(
            "length is a whole number from 0 to {MOST_LETTERS}, not {length}"
        )));
    }

    let length = usize::try_from(length).map_err(ResolverError::other)?;
    let mut value = String::new();

    value
        .try_reserve_exact(length)
        .map_err(ResolverError::other)?;
    value.extend(std::iter::repeat_n('x', length));

    Ok(value)
}

fn name_of(session: Option<&CallSession>) -> Value {
    let Some(session) = session else {
        return Value::Null;
    };

    if session.identifier.is_none() {
        return session.data.clone().unwrap_or(Value::Null);
    }

    session
        .data
        .as_ref()
        .and_then(|data| data.get("sub"))
        .cloned()
        .unwrap_or(Value::Null)
}

// whether the hook `known` admits a session: ada's or grace's, one named `breaks` failing it
//
// # Panics
//
// For a session named `breaks`, on purpose: its server answers PROCEDURE_FAILED and reports it.
fn is_known(session: Option<&CallSession>) -> bool {
    let name = name_of(session);

    assert!(name != "breaks", "this admission breaks, on purpose");

    name == "ada" || name == "grace"
}

fn named_of(request: &Value) -> (Vec<&str>, Option<&Map<String, Value>>) {
    let given = request.as_object();
    let mut keys: Vec<&str> =
        given.map_or_default(|given| given.keys().map(String::as_str).collect());

    keys.sort_unstable();

    (keys, given)
}

/// The session `request` names: a `JWT`'s by its issuer and its `sub` or `sid`, or an
/// `ELSEWHERE`'s by its id.
///
/// # Errors
///
/// A [`ProgrammerError`] for a request that names it otherwise.
pub fn identifier_of(request: &Value) -> Result<SessionIdentifier, ProgrammerError> {
    let (keys, given) = named_of(request);
    let text = |name: &str| {
        given
            .and_then(|given| given.get(name))
            .and_then(Value::as_str)
            .map(str::to_owned)
    };

    match (
        keys.as_slice(),
        text("issuer"),
        text("sub"),
        text("sid"),
        text("id"),
    ) {
        (["issuer", "sub"], Some(issuer), Some(sub), _, _) => {
            Ok(SessionIdentifier::Sub { issuer, sub })
        }
        (["issuer", "sid"], Some(issuer), _, Some(sid), _) => {
            Ok(SessionIdentifier::Sid { issuer, sid })
        }
        (["id"], _, _, _, Some(id)) => Ok(SessionIdentifier::Id { id }),
        _ => Err(ProgrammerError::new(
            "endSession names a session by {\"issuer\",\"sub\"}, {\"issuer\",\"sid\"} or {\"id\"} alone",
        )),
    }
}

/// The issuer `request` names.
///
/// # Errors
///
/// A [`ProgrammerError`] for a request that names it otherwise.
pub fn issuer_of(request: &Value) -> Result<String, ProgrammerError> {
    let (keys, given) = named_of(request);

    match (
        keys.as_slice(),
        given
            .and_then(|given| given.get("issuer"))
            .and_then(Value::as_str),
    ) {
        (["issuer"], Some(issuer)) => Ok(issuer.to_owned()),
        _ => Err(ProgrammerError::new(
            "endSessionsOf names an issuer by {\"issuer\"} alone, a string",
        )),
    }
}

// the key a call's ticks are held under: its connection's, in its call's session
fn holds_key_of(props: &Props) -> String {
    json!([
        props.connection_handle.as_ref(),
        session_key_of(
            props
                .session
                .as_ref()
                .and_then(|session| session.identifier.as_ref())
        )
    ])
    .to_string()
}

fn failed(error: ProgrammerError) -> ResolverError {
    ResolverError::other(error)
}

/// A procedure of the interop service, every payload JSON.
pub type InteropDescriptor = Descriptor<JsonCodec, JsonCodec>;

/// The interop service as it is offered: its server, and the descriptors that server holds, the
/// same ones its handles answer to.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct OfferedInterop {
    /// The service's server.
    pub service: ServiceServer,
    /// The descriptors it was built of, beadc's.
    pub procedures: &'static InteropProcedures,
    /// `checked`, made again from beadc's with its rules: the blueprint binds json, whose rules
    /// are a function its side is given (spec 18.1).
    pub checked: InteropDescriptor,
}

// * checked, its descriptor made again from the generated one with its rules, as the C# side makes
// it: the procedure, its admission and its codecs beadc's
fn checked_of(procedures: &InteropProcedures) -> Result<InteropDescriptor, ProgrammerError> {
    let generated = &procedures.checked;

    request_of(DescriptorInit {
        procedure: generated.procedure().clone(),
        admission: generated.admission(),
        failures: generated.failures().to_vec(),
        request: JsonCodec,
        result: JsonCodec,
        validate: Some(validator_of(rules_of_checked)),
    })
}

/// The interop service, offered on `server`.
///
/// The calls to `slow` each connection cancelled are counted per connection, for `cancellations`
/// to answer, but those of a `slow` deaf to its signal, `heeds: false`, or answered first,
/// `answersFirst: true`.
///
/// # Errors
///
/// A [`ProgrammerError`] its server refuses a resolver with.
#[expect(
    clippy::too_many_lines,
    reason = "one resolver per procedure, as the service states them"
)]
pub fn offer_interop(server: &Server) -> Result<OfferedInterop, ProgrammerError> {
    // its rules judge every value, through the validators' runtime generated code judges by
    let procedures = InteropProcedures::get()?;
    let checked = checked_of(procedures)?;
    let mut options = ServiceServerOptions::default();

    options.admissions = Some(BTreeMap::from([
        (
            "known",
            AdmissionHook {
                admits: Arc::new(|request| is_known(request.session.as_deref())),
                detail: Some("this procedure knows nobody of that name".to_owned()),
            },
        ),
        (
            "nobody",
            AdmissionHook {
                admits: Arc::new(|_request| false),
                detail: Some("this procedure admits nobody".to_owned()),
            },
        ),
        (
            "writer",
            AdmissionHook {
                admits: Arc::new(|request| name_of(request.session.as_deref()) == "ada"),
                detail: Some("this procedure lets writers alone in".to_owned()),
            },
        ),
    ]));

    // the generated procedures, checked made again with its rules, so one service server answers
    // them all, as the other sides' do
    let all = procedures
        .all()
        .into_iter()
        .map(|procedure| {
            if procedure.procedure() == checked.procedure() {
                ServiceProcedure::from(&checked)
            } else {
                procedure
            }
        })
        .collect();
    let interop = ServiceServer::new(all, &options)?;
    let kept = Arc::new(Kept {
        cancellations: Mutex::new(BTreeMap::new()),
        destinations: Mutex::new(Vec::new()),
        holds: Mutex::new(BTreeMap::new()),
    });
    let router = server.router().clone();
    let sessions = server.sessions().clone();
    let procedures_of: &InteropProcedures = procedures;

    interop.on(
        &procedures_of.echo,
        callback_of(|request, response| response.answer(request.payload)),
    )?;

    interop.on(
        &procedures_of.fail,
        callback_of(|_request, response| {
            response.fail(&InteropFailures::ON_PURPOSE.of("this procedure fails, on purpose"))
        }),
    )?;

    // cancelled first, it answers all the same, an answer its router must not send; it waits on its
    // server's clock, which its router runs on. Deaf, `heeds: false`, it waits on its timer alone and
    // counts no cancellation; `answersFirst`, it answers at once, then waits before it settles, its
    // resolver outliving its call (spec 9.2, step 3); any other member is ignored
    {
        let kept = Arc::clone(&kept);
        let clock = router.clock();

        interop.on(
            &procedures_of.slow,
            callback_of(move |request, response| {
                let kept = Arc::clone(&kept);
                // * its pause is held before it answers or arms anything
                let held = match pause_of(&request.payload) {
                    Ok(held) => held,
                    Err(refusal) => return Box::pin(async move { Err(failed(refusal)) }),
                };
                // held under 2³¹ milliseconds, it fits
                let milliseconds = u64::try_from(held.as_millis()).unwrap_or(u64::MAX);
                let is_heeding = request.payload.get("heeds") != Some(&Value::Bool(false));
                let is_answering_first =
                    request.payload.get("answersFirst") == Some(&Value::Bool(true));
                let (woken, wait) = oneshot::channel::<()>();
                let mut woken = Some(woken);
                let timer = clock.arm(
                    Schedule::Once(held),
                    Box::new(move || {
                        if let Some(woken) = woken.take() {
                            woken.send(()).ok();
                        }
                    }),
                );

                Box::pin(async move {
                    let timer = timer.map_err(ResolverError::other)?;

                    // * its answer goes out through its router as it is made, and the handler runs
                    // on after it
                    if is_answering_first {
                        response.answer(json!(milliseconds)).await?;
                    }

                    let signal = request.signal.token().clone();
                    let mut wait = core::pin::pin!(wait);
                    let mut cancelled = core::pin::pin!(signal.cancelled());
                    let is_cancelled = core::future::poll_fn(|context| {
                        if wait.as_mut().poll(context).is_ready() {
                            return core::task::Poll::Ready(false);
                        }

                        if is_heeding && cancelled.as_mut().poll(context).is_ready() {
                            return core::task::Poll::Ready(true);
                        }

                        core::task::Poll::Pending
                    })
                    .await;

                    if is_cancelled {
                        timer.cancel();
                    }

                    // answered first, its call ended before: nothing was cancelled
                    if is_cancelled && !is_answering_first {
                        let mut cancellations = locked(&kept.cancellations);
                        let count = cancellations
                            .entry(Arc::clone(&request.connection_handle))
                            .or_insert(0);

                        *count = count.saturating_add(1);
                        drop(cancellations);
                    }

                    if is_answering_first {
                        return Ok(());
                    }

                    response.answer(json!(milliseconds)).await
                })
            }),
        )?;
    }

    {
        let kept = Arc::clone(&kept);

        interop.on(
            &procedures_of.cancellations,
            callback_of(move |request, response| {
                let count = locked(&kept.cancellations)
                    .get(&request.connection_handle)
                    .copied()
                    .unwrap_or(0);

                response.answer(json!(count))
            }),
        )?;
    }

    interop.on(
        &procedures_of.denied,
        callback_of(|_request, response| response.answer(Value::Null)),
    )?;

    interop.on(
        &procedures_of.guarded,
        callback_of(|request, response| response.answer(request.payload)),
    )?;

    // never reached: its first rule admits nobody
    interop.on(
        &procedures_of.barred,
        callback_of(|_request, response| response.answer(Value::Null)),
    )?;

    interop.on(
        &procedures_of.broken,
        callback_of(|_request, _response| {
            Box::pin(async { Err(ResolverError::other("this procedure breaks, on purpose")) })
        }),
    )?;

    interop.on(
        &procedures_of.bytes,
        callback_of(|request, response| {
            // a whole number from 0, however JSON writes it: the reader made it an integer
            let Some(length) = request.payload.get("length").and_then(Value::as_u64) else {
                return Box::pin(async {
                    Err(ResolverError::other(format!(
                        "length is a whole number from 0 to {MOST_LETTERS}, and required"
                    )))
                });
            };

            match bytes_of(length) {
                Ok(value) => response.answer(Value::String(value)),
                Err(refused) => Box::pin(async move { Err(refused) }),
            }
        }),
    )?;

    // held, it subscribes its requester first, in its call's session, then answers once that
    // session's ticks on its connection notified
    {
        let kept = Arc::clone(&kept);

        interop.on_notifying(
            &procedures_of.ticks,
            callback_of(move |request, response| {
                let kept = Arc::clone(&kept);

                Box::pin(async move {
                    let fail = request.payload.get("fail") == Some(&Value::Bool(true));
                    let hold = request
                        .payload
                        .get("hold")
                        .and_then(Value::as_f64)
                        .filter(|hold| *hold >= 1.0);
                    let Some(hold) = hold else {
                        return response.answer(Value::Null).await;
                    };

                    response
                        .register_notification()
                        .await
                        .map_err(ResolverError::other)?;

                    let (released, release) = oneshot::channel::<()>();
                    let (answered, answer) = oneshot::channel::<()>();
                    let key = holds_key_of(&request);

                    let remaining = hold;

                    locked(&kept.holds).entry(key).or_default().push(Hold {
                        remaining,
                        released,
                        answered: answer,
                    });

                    drop(release.await);

                    let outcome = if fail {
                        response
                            .fail(
                                &InteropFailures::ON_PURPOSE.of("this procedure fails, on purpose"),
                            )
                            .await
                    } else {
                        response.answer(Value::Null).await
                    };

                    answered.send(()).ok();

                    outcome
                })
            }),
        )?;
    }

    // notifies the subscription its call's session holds on its connection, or, given a role, each
    // one there whose session names it, then lets the ticks of its call's session it was the last for
    // answer, before it does
    {
        let kept = Arc::clone(&kept);
        let ticks = interop.notifier_of(&procedures_of.ticks)?;

        interop.on(
            &procedures_of.tick,
            callback_of(move |request, response| {
                let kept = Arc::clone(&kept);
                let ticks = ticks.clone();

                Box::pin(async move {
                    let key = request
                        .payload
                        .get("key")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    let role = request
                        .payload
                        .get("role")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    let value = request.payload.get("value").cloned().unwrap_or(Value::Null);
                    let session_key = session_key_of(
                        request
                            .session
                            .as_ref()
                            .and_then(|session| session.identifier.as_ref()),
                    );
                    let held = holds_key_of(&request);
                    let mut options = NotifyOptions::default().filter(Arc::new(
                        move |subscriber: &bead::Subscriber| {
                            let subscribed = subscriber.session.as_deref();

                            role.as_ref().map_or_else(
                                || {
                                    session_key_of(
                                        subscribed.and_then(|session| session.identifier.as_ref()),
                                    ) == session_key
                                },
                                |role| names_role(subscribed, role),
                            )
                        },
                    ));

                    options.key = key.map(bead::NotificationKey::Text);

                    ticks
                        .to(&request.connection_handle)
                        .notify(value, &options)
                        .await;

                    let due: Vec<Hold> = {
                        let mut holds = locked(&kept.holds);
                        let mut due = Vec::new();
                        let mut still = Vec::new();

                        for mut hold in holds.remove(&held).unwrap_or_default() {
                            hold.remaining -= 1.0;

                            // * a hold counted down to 0 exactly, as the other sides count it
                            if hold.remaining.abs() < f64::EPSILON {
                                due.push(hold);
                            } else {
                                still.push(hold);
                            }
                        }

                        holds.insert(held, still);

                        due
                    };

                    for hold in due {
                        hold.released.send(()).ok();
                        drop(hold.answered.await);
                    }

                    response.answer(Value::Null).await
                })
            }),
        )?;
    }

    // a new session each time, as the one it replaces ends: its token is drawn anew; a timeout not
    // given is left out, for the sessions' default, without end
    {
        let sessions = sessions.clone();

        interop.on(
            &procedures_of.login,
            callback_of(move |request, response| {
                let sessions = sessions.clone();

                Box::pin(async move {
                    let payload = &request.payload;
                    let connection_timeout =
                        duration_of("connectionTimeout", payload.get("connectionTimeout"))
                            .map_err(failed)?;
                    let session_timeout =
                        duration_of("sessionTimeout", payload.get("sessionTimeout"))
                            .map_err(failed)?;
                    let name = payload.get("name").cloned().unwrap_or(Value::Null);
                    let mut session = sessions.create(Arc::clone(&request.connection_handle));

                    session.connection_inactivity_timeout = connection_timeout;
                    session.session_inactivity_timeout = session_timeout;
                    session.data = Some(name.clone());
                    sessions
                        .set(session)
                        .map_err(ResolverError::other)?
                        .await
                        .map_err(ResolverError::other)?;

                    response.answer(name).await
                })
            }),
        )?;
    }

    // ended before it answers, so its answer — or the failure ending a subscription — announces
    // it; a call in a credential's session is denied
    {
        interop.on(
            &procedures_of.logout,
            callback_of(move |request, response| {
                let sessions = sessions.clone();

                Box::pin(async move {
                    if request
                        .session
                        .as_ref()
                        .is_some_and(|session| session.identifier.is_some())
                    {
                        return response
                            .fail(
                                &Failure::protocol(ProtocolCode::ACCESS_DENIED, RouterSide::Server)
                                    .saying("a call in a credential's session ends no connection's session"),
                            )
                            .await;
                    }

                    sessions.delete(Arc::clone(&request.connection_handle)).await.map_err(ResolverError::other)?;

                    response.answer(Value::Null).await
                })
            }),
        )?;
    }

    // the name its call's session holds, whatever its connection's holds meanwhile
    interop.on(
        &procedures_of.whoami,
        callback_of(|request, response| response.answer(name_of(request.session.as_deref()))),
    )?;

    // the server asks its client back, by a command, before it answers
    {
        let clock = interop.command_of(&procedures_of.clock)?;

        interop.on(
            &procedures_of.ask,
            callback_of(move |request, response| {
                let clock = clock.clone();

                Box::pin(async move {
                    let time = clock
                        .to(&request.connection_handle)
                        .call(
                            Value::String(QUESTION.to_owned()),
                            &CommandOptions::default()
                                .timeout(Duration::from_millis(CLOCK_MILLISECONDS)),
                        )
                        .map_err(failed)?
                        .await
                        .map_err(ResolverError::other)?;

                    response.answer(time).await
                })
            }),
        )?;
    }

    // its caller's connection, as the destination it names, with the audience it verifies
    {
        let kept = Arc::clone(&kept);
        let router = router.clone();

        interop.on(
            &procedures_of.register,
            callback_of(move |request, response| {
                let kept = Arc::clone(&kept);
                let router = router.clone();

                Box::pin(async move {
                    let payload = &request.payload;
                    let destination = destination_of(payload).map_err(failed)?;
                    let audience = audience_of(payload).map_err(failed)?;
                    let timeout = duration_of("timeout", payload.get("timeout")).map_err(failed)?;
                    let is_registered = router
                        .destinations()
                        .iter()
                        .any(|held| held.destination_id == destination);
                    let replaced = locked(&kept.destinations)
                        .iter()
                        .find(|(held, _, _)| *held == destination)
                        .map(|(_, _, registration)| registration.clone());

                    if is_registered
                        && !replaced
                            .as_ref()
                            .is_some_and(DestinationRegistration::is_closed)
                    {
                        return response
                            .fail(
                                &InteropFailures::REGISTERED_ALREADY
                                    .of("that destination is registered already"),
                            )
                            .await;
                    }

                    let mut options = DestinationOptions::default();

                    options.audience = audience;
                    options.destination_id = Some(destination);
                    options.replaces = if is_registered { replaced } else { None };
                    options.timeout = timeout;

                    let registration = router
                        .register_destination(
                            RelayTarget::Connection(Arc::clone(&request.connection_handle)),
                            &options,
                        )
                        .map_err(failed)?;

                    // ! taken out first, so the order kept is the order registered
                    {
                        let mut destinations = locked(&kept.destinations);

                        destinations.retain(|(held, _, _)| *held != destination);
                        destinations.push((
                            destination,
                            Arc::clone(&request.connection_handle),
                            registration,
                        ));
                    }

                    response.answer(json!(destination)).await
                })
            }),
        )?;
    }

    // the destination its caller's connection registered last, taken out and forgotten
    {
        let kept = Arc::clone(&kept);

        interop.on(
            &procedures_of.unregister,
            callback_of(move |request, response| {
                let taken = {
                    let mut destinations = locked(&kept.destinations);
                    let last = destinations
                        .iter()
                        .rposition(|(_, handle, _)| *handle == request.connection_handle);
                    let taken = last.map(|at| destinations.remove(at));

                    drop(destinations);

                    taken
                };

                match taken {
                    None => response.answer(Value::Bool(false)),
                    Some((_, _, registration)) => {
                        response.answer(Value::Bool(registration.unregister()))
                    }
                }
            }),
        )?;
    }

    // ends a credential's session by its identifier on every connection that keeps it, and answers
    // once it did
    {
        let router = router.clone();

        interop.on(
            &procedures_of.end_session,
            callback_of(move |request, response| {
                let router = router.clone();

                Box::pin(async move {
                    let identifier = identifier_of(&request.payload).map_err(failed)?;

                    router.end_session(identifier).await;

                    response.answer(Value::Null).await
                })
            }),
        )?;
    }

    {
        interop.on(
            &procedures_of.end_sessions_of,
            callback_of(move |request, response| {
                let router = router.clone();

                Box::pin(async move {
                    let issuer = issuer_of(&request.payload).map_err(failed)?;

                    router.end_sessions_of(issuer).await;

                    response.answer(Value::Null).await
                })
            }),
        )?;
    }

    // its rules took it before it came: an array of names, each of 1 to 3 characters
    interop.on(
        &checked,
        callback_of(|request, response| {
            let count = names_of(&request.payload).map_or(0, |names| names.len());

            response.answer(json!(count))
        }),
    )?;

    interop.offer(server)?;

    Ok(OfferedInterop {
        service: interop,
        procedures,
        checked,
    })
}

/// What a client of the interop service answers its server: the `clock` command, `"noon"`.
///
/// # Errors
///
/// A [`ProgrammerError`] its services refuse the resolver with.
pub fn offer_interop_client<T: ClientTransport + ?Sized>(
    client: &Client<T>,
) -> Result<(), ProgrammerError> {
    let procedures = InteropProcedures::get()?;

    client
        .services()
        .get_command_resolver(
            procedures.clock.procedure(),
            RequestResolverDependencies::new(JsonCodec, JsonCodec),
        )?
        .on(callback_of(|_request, response| {
            response.answer(Value::String("noon".to_owned()))
        }))
}
