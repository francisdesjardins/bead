//! A notification a client hears: its subscribing call made once its first callback registers, each
//! payload handed to every callback registered, and the subscription left once the last is taken
//! away. Asked for with the codecs of another copy of its messages, it is one notification of two
//! copies, each callback hearing what its own copy reads.

use core::any::{Any, TypeId};
use core::fmt;
use core::pin::Pin;
use core::task::Poll;
use std::collections::{HashMap, HashSet};
use std::error::Error;
use std::sync::{Arc, Mutex, Weak};

use bytes::Bytes;
use tokio::sync::{Notify, oneshot};

use super::{
    Inner, Maker, RegistrationOptions, Request, RequestDependencies, RequestShared, RouterLike,
    ServiceManager, Step, Subscribing, Traced, Validate, traced,
};
use crate::debug::{DebugDirection, DebugType};
use crate::envelope::constants::ProtocolCode;
use crate::envelope::payloads::{CodecRefusal, PayloadCodec, encoded};
use crate::failures::errors::{CallError, DifferentRequestError, ProgrammerError};
use crate::failures::failure::Failure;
use crate::router::client::{NotificationLike, UnregisterNotificationOptions};
use crate::router::core::DISPOSED;
use crate::router::types::{BoxFuture, RequestCredential, RouterError};
use crate::runtime::lock::locked;
use crate::service::identity::Procedure;
use crate::transport::{caught, caught_future};

/// What hears a notification's payload: what it settles with is reported when it fails.
///
/// What it panics is its failure. A notification's callbacks run together, one that waits holding
/// back none of the others, and the notification settles once each has.
pub type NotificationCallback<T> =
    Arc<dyn Fn(T) -> BoxFuture<Result<(), Arc<dyn Error + Send + Sync>>> + Send + Sync>;

/// What tells the server a subscription is left, with its call id and its answer.
pub type Unsubscribe<T> = Arc<dyn Fn(u32, T) -> BoxFuture<Result<(), CallError>> + Send + Sync>;

/// What a notification reads and writes by.
pub struct NotificationDependencies<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> {
    /// Its subscribing request's codec.
    pub request: Req,
    /// Its subscribing request's result's codec.
    pub result: Res,
    /// Its notification's codec.
    pub notification: Not,
    /// The rules its subscribing request is judged by.
    pub validate: Option<Validate<Req::Value>>,
    /// Whether its rules stop at the first violation.
    pub fail_fast: bool,
    /// What tells the server a subscription is left; none cancels its call. It is called where its
    /// own ask subscribed, by the last callback out, of whichever ask. A registration made
    /// meanwhile waits for it, so one it awaits itself never settles. Neither the registration's
    /// timeout nor its signal ends that wait, nor does a new connection.
    pub unsubscribe: Option<Unsubscribe<Res::Value>>,
    /// The notifications its subscription takes ahead of what its callbacks settled, paced; none
    /// paces nothing.
    pub window: Option<u64>,
}

impl<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> fmt::Debug
    for NotificationDependencies<Req, Res, Not>
{
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NotificationDependencies")
            .field("window", &self.window)
            .finish_non_exhaustive()
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec>
    NotificationDependencies<Req, Res, Not>
{
    /// A requester's `dependencies`, and the codec of the notification it hears: unpaced, its
    /// subscription cancelled as it is left.
    #[must_use]
    pub fn new(dependencies: RequestDependencies<Req, Res>, notification: Not) -> Self {
        let RequestDependencies {
            request,
            result,
            validate,
            fail_fast,
        } = dependencies;

        Self {
            request,
            result,
            notification,
            validate,
            fail_fast,
            unsubscribe: None,
            window: None,
        }
    }
}

// a settling many wait on: the registration in flight, or what ends
#[derive(Default)]
struct Settling {
    outcome: Mutex<Option<Result<(), CallError>>>,
    done: Notify,
}

impl Settling {
    async fn wait(&self) -> Result<(), CallError> {
        loop {
            let notified = self.done.notified();
            let mut notified = core::pin::pin!(notified);

            notified.as_mut().enable();

            let outcome = locked(&self.outcome).clone();

            if let Some(outcome) = outcome {
                return outcome;
            }

            notified.await;
        }
    }

    fn settle(&self, outcome: Result<(), CallError>) {
        *locked(&self.outcome) = Some(outcome);
        self.done.notify_waiters();
    }
}

type CallbackSettled = Result<(), Arc<dyn Error + Send + Sync>>;

// what tells the server a subscription is left, its call id and its answer in it, typed by the copy
// that subscribed
type Leaving = Box<dyn FnOnce() -> BoxFuture<Result<(), CallError>> + Send>;

// one copy of a notification as what its copies share sees it: what reads a payload once for its
// callbacks, its types set aside
trait NotificationReader: Any + Send + Sync {
    fn read(&self, payload: &Bytes) -> Result<Read, CodecRefusal>;

    fn traced(&self, read: &Read) -> Option<Traced>;

    // `bytes`, which its request's codec wrote, a map's entries put in one order
    fn in_order(&self, bytes: &Bytes) -> Bytes;
}

// a copy, held by what it reads for
type Reader = Arc<dyn NotificationReader>;

// what finds a copy among many. ! By key: a codec written in place is a copy for each callback, and a
// list searched for each grows with their square
fn address_of(copy: &Reader) -> usize {
    Arc::as_ptr(copy).addr()
}

// what a copy read, its type set aside
type Read = Box<dyn Any + Send>;

// what a copy read of a notification, or why it did not
struct Reading {
    copy: Reader,
    read: Result<Read, RouterError>,
}

// what calls a callback with what its copy read
type Calling = Box<dyn Fn(&Read) -> BoxFuture<CallbackSettled> + Send + Sync>;

// a callback registered: the copy that reads for it, and what calls it
struct Listening {
    id: u64,
    copy: Reader,
    call: Calling,
}

// a request as its registration wrote it, and the copy whose codec did
#[derive(Clone)]
struct Written {
    bytes: Bytes,
    by: Reader,
}

impl Written {
    // whether `other` was written to the same bytes, protobuf's maps in any order. ! Each read by its own
    // codec: two copies of one message can declare its fields differently
    fn is_same_as(&self, other: &Self) -> bool {
        self.bytes == other.bytes
            || (self.bytes.len() == other.bytes.len() && self.in_order() == other.in_order())
    }

    fn in_order(&self) -> Bytes {
        self.by.in_order(&self.bytes)
    }
}

// what one registration asks for: what hears it, its request as it was written, or why it did not,
// and whether it joins whatever subscription there is
struct Ask {
    call: Calling,
    written: Result<Written, CodecRefusal>,
    joins_existing: bool,
}

impl Ask {
    // whether it asks for what `held` asked for
    fn is_same_as(&self, held: Option<&Written>) -> bool {
        matches!((&self.written, held), (Ok(asked), Some(held)) if asked.is_same_as(held))
    }

    // why it cannot join the subscription `held` asked for, if it cannot
    fn refusal_of(&self, held: Option<&Written>, procedure: &Procedure) -> Option<CallError> {
        if self.joins_existing {
            return None;
        }

        match &self.written {
            Err(refused) => Some(CallError::Other(Arc::new(refused.clone()))),
            Ok(_) if self.is_same_as(held) => None,
            Ok(_) => Some(CallError::DifferentRequest(Box::new(
                DifferentRequestError::new(procedure.clone()),
            ))),
        }
    }
}

// what a copy's subscribing request gives: what leaves the subscription, if anything does
type Subscribed = BoxFuture<Result<Option<Leaving>, CallError>>;

struct State {
    // one for each set of codecs it was asked for with, in their order, the first always there
    copies: Vec<Reader>,
    // the callbacks of every copy, in the order they registered
    listening: Vec<Arc<Listening>>,
    // the copy whose request subscribed last
    subscriber: Option<Reader>,
    next: u64,
    // the request that subscribed, or the one in flight; none when it is not known, as for a
    // notification the application had the router hold by hand
    request: Option<Written>,
    registering: Option<Arc<Settling>>,
    // what the next request waits for: the last callback leaving, or a registration dropped under way
    ending: Option<Arc<Settling>>,
    leaving: Option<Leaving>,
    generation: u64,
}

// what the copies of a notification share, and what its router holds of them: its subscription and
// its state
struct NotificationShared {
    manager: Arc<Inner>,
    // its manager's router, a client's, through the port
    router: Arc<dyn RouterLike>,
    procedure: Procedure,
    window: Option<u64>,
    state: Mutex<State>,
    // itself, as its router holds it
    own: Weak<Self>,
}

impl fmt::Debug for NotificationShared {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Notification")
            .field("procedure", &self.procedure)
            .finish_non_exhaustive()
    }
}

impl NotificationShared {
    // the last callback out stops the notification: at the other end first, when it can be told,
    // so none comes for it after, then in the router
    async fn leave(self: &Arc<Self>) -> Result<(), CallError> {
        let leaving = locked(&self.state).leaving.take();
        let mut outcome = Ok(());
        // taken away at the other end, acknowledged: nothing is left there to cancel
        let mut is_acknowledged = false;

        if let Some(leaving) = leaving {
            // ! the application's: its panic is its failure, and one let through would leave the
            // notification leaving for ever, each later registration waiting for it
            let left = match caught(("an unsubscribe", leaving)) {
                Ok(leaving) => caught_future(("an unsubscribe", leaving)).await,
                Err(panicked) => Err(panicked),
            };

            match left.unwrap_or_else(|panicked| Err(CallError::Other(Arc::new(panicked)))) {
                Ok(()) => is_acknowledged = true,
                Err(error) => outcome = Err(error),
            }
        }

        let options = UnregisterNotificationOptions {
            cancel: Some(!is_acknowledged),
        };

        self.router
            .unregister_notification(&liked_of(self), &options)
            .await;

        outcome
    }

    fn trace(&self, (error, rx): (Option<RouterError>, Option<Traced>)) {
        if !self.manager.is_debugging() {
            return;
        }

        self.manager.trace(
            &self.procedure,
            Step {
                call_id: None,
                connection_handle: None,
                direction: DebugDirection::Rx,
                error: error.map(|error| {
                    let traced: super::TracedError = Arc::new(error);

                    traced
                }),
                is_answered: false,
                options: None,
                rx,
                started: self.manager.notified_now(),
                tx: None,
                call_type: DebugType::Notification,
            },
        );
    }

    // * decided as it is made: the first registration made is the one whose payload subscribes, by
    // `subscribing`, its copy's request
    fn register(
        self: &Arc<Self>,
        (copy, ask): (Reader, Ask),
        subscribing: impl FnOnce(Arc<dyn NotificationLike>) -> Subscribed + Send + 'static,
    ) -> BoxFuture<Result<NotificationRegistration, CallError>> {
        let made = Arc::clone(self);
        let (id, (own, reader), way, let_go) = {
            let mut state = locked(&self.state);
            let mut let_go = None;

            // ! a leave under way still has its router hold the notification: what comes after it
            // subscribes anew once it settled
            let is_held = state.ending.is_none() && self.router.has_notification(&liked_of(self));
            let way = match (state.registering.clone(), is_held) {
                (Some(registering), _) => Way::Joins(registering),
                (None, true) => Way::Held,
                (None, false) => {
                    let settling = Arc::new(Settling::default());

                    // ! held no more, with nothing under way: its application let go of it by hand. Those
                    // registered on that subscription asked for it, not for another request
                    if state.ending.is_none()
                        && !state.listening.is_empty()
                        && !ask.is_same_as(state.request.as_ref())
                    {
                        state.generation = state.generation.saturating_add(1);
                        let_go =
                            Some((core::mem::take(&mut state.listening), state.leaving.take()));
                    }

                    state.registering = Some(Arc::clone(&settling));
                    state.request = ask.written.clone().ok();

                    Way::Subscribes {
                        settling,
                        after: state.ending.clone(),
                    }
                }
            };

            // ! before it listens: one refused hears nothing
            if !matches!(way, Way::Subscribes { .. })
                && let Some(refusal) = ask.refusal_of(state.request.as_ref(), &self.procedure)
            {
                drop(state);

                return Box::pin(async move { Err(refusal) });
            }

            let id = state.next;

            state.next = state.next.saturating_add(1);

            let reader = Arc::clone(&copy);

            // listening first, so a notification the registration lets through is not lost
            state.listening.push(Arc::new(Listening {
                id,
                copy,
                call: ask.call,
            }));

            (id, (state.generation, reader), way, let_go)
        };

        // the application's callbacks, dropped with nothing locked
        drop(let_go);

        if matches!(way, Way::Held) {
            return Box::pin(async move {
                Ok(NotificationRegistration {
                    shared: made,
                    id,
                    own,
                })
            });
        }

        let (reply, outcome) = oneshot::channel();

        // * the registration goes as it is made, in a task of its own: its future only waits, and
        // one dropped subscribes all the same
        self.router.cover(Box::pin(async move {
            let subscribed = match way {
                Way::Joins(registering) => registering.wait().await,
                Way::Held => Ok(()),
                Way::Subscribes { settling, after } => {
                    if let Some(ending) = after {
                        drop(ending.wait().await);
                    }

                    let before = locked(&made.state).subscriber.replace(reader);

                    drop(before);

                    let subscribed = made.subscribe((own, subscribing)).await;
                    // ! its own outcome told before the registrations that joined it hear theirs
                    let told = made.outcome_of(((id, own), subscribed.clone()));

                    // ! a router may hold it when what follows fails, as a subscription can, or tell it
                    // dropped once it was registered again: let go before this settles, for the next to
                    // register it
                    if told.is_err() && made.router.has_notification(&liked_of(&made)) {
                        made.router
                            .unregister_notification(
                                &liked_of(&made),
                                &UnregisterNotificationOptions::default(),
                            )
                            .await;
                    }

                    {
                        let mut state = locked(&made.state);

                        // ! one that failed holds nothing, and another's may have taken its place by now
                        if subscribed.is_err()
                            && state
                                .registering
                                .as_ref()
                                .is_some_and(|held| Arc::ptr_eq(held, &settling))
                        {
                            state.request = None;
                        }

                        state.over(&settling);
                    }

                    drop(reply.send(told));
                    settling.settle(subscribed);

                    return;
                }
            };

            drop(reply.send(made.outcome_of(((id, own), subscribed))));
        }));

        Box::pin(async move {
            outcome
                .await
                .unwrap_or_else(|_gone| Err(CallError::Disconnected(DISPOSED.to_owned())))
        })
    }

    // held before it is asked for: a notification sent right behind the answer can come before
    // anything waiting on the answer runs; asked for once its router subscribed it
    async fn subscribe(
        self: &Arc<Self>,
        (own, subscribing): (
            u64,
            impl FnOnce(Arc<dyn NotificationLike>) -> Subscribed + Send,
        ),
    ) -> Result<(), CallError> {
        let liked = liked_of(self);

        self.router
            .register_notification(Arc::clone(&liked))
            .map_err(CallError::Refused)?
            .await?;
        // ! a subscription made for callbacks dropped would reach none, and nothing would leave it
        self.held_since(own)?;

        // none set aside too, over what a subscription dropped before may have left
        let leaving = subscribing(liked).await.map_err(|refused| {
            // ! a router refuses as a programmer's error the call for a notification it holds no more:
            // one let go of as it was about to ask went with its connection, told already or not
            if matches!(refused, CallError::Refused(_))
                && !self.router.has_notification(&liked_of(self))
            {
                return self.dropped();
            }

            refused
        })?;
        let before = core::mem::replace(&mut locked(&self.state).leaving, leaving);

        drop(before);

        Ok(())
    }

    // a registration's outcome once its subscription settled: a callback whose subscription failed,
    // or went with its connection meanwhile, listens no more
    fn outcome_of(
        self: &Arc<Self>,
        ((id, own), subscribed): ((u64, u64), Result<(), CallError>),
    ) -> Result<NotificationRegistration, CallError> {
        // dropped with its connection meanwhile: nothing is left to listen to
        let outcome = subscribed.and_then(|()| self.held_since(own));

        if let Err(error) = outcome {
            let taken = locked(&self.state).take(id);

            drop(taken);

            return Err(error);
        }

        Ok(NotificationRegistration {
            shared: Arc::clone(self),
            id,
            own,
        })
    }

    // whether its notification was dropped since a registration of the generation `own` was made
    fn held_since(&self, own: u64) -> Result<(), CallError> {
        if own == locked(&self.state).generation {
            return Ok(());
        }

        Err(self.dropped())
    }

    // why a registration whose notification was dropped fails
    fn dropped(&self) -> CallError {
        CallError::Disconnected(format!(
            "{} was dropped with its connection",
            self.procedure.procedure_name
        ))
    }

    // what `copy` reads of a payload, or why it does not
    fn read_by(&self, (copy, payload): (&Reader, &Bytes)) -> Result<Read, RouterError> {
        copy.read(payload).map_err(|refused| {
            RouterError::Failure(
                Failure::protocol(
                    ProtocolCode::PAYLOAD_UNDECODABLE,
                    crate::envelope::constants::RouterSide::Client,
                )
                // ! a detail of the side's own words: its codec's reason, in spec 17.2's words; the
                // rest in its cause
                .saying(refused.reason().to_owned())
                .of_call(Some(self.procedure.address()), None)
                .caused_by(Arc::new(refused)),
            )
        })
    }
}

impl State {
    // `settling` is over: no registration joins it, and none waits for it, as one dropped under way is
    // waited for
    fn over(&mut self, settling: &Arc<Settling>) {
        for held in [&mut self.registering, &mut self.ending] {
            held.take_if(|held| Arc::ptr_eq(held, settling));
        }
    }

    // ! what it gives back is dropped with nothing locked: what a callback owns is the
    // application's, and its drop may take another registration away
    fn take(&mut self, id: u64) -> Option<Arc<Listening>> {
        let at = self.listening.iter().position(|held| held.id == id)?;

        Some(self.listening.remove(at))
    }

    // ! what comes as the last callback leaves is of the subscription left: those registered meanwhile
    // asked for another, and hear none of it
    fn hearing(&self) -> &[Arc<Listening>] {
        if self.ending.is_some() {
            return &[];
        }

        &self.listening
    }

    // the copies that read a notification: each a callback listens by, the earliest first. ! As the
    // last callback leaves, none listens and the copy that subscribed reads: another may never have
    // been listened on. The rest is empty for a program of one copy, and allocates nothing
    fn readers(&self) -> Option<(Reader, Vec<Reader>)> {
        let first = self
            .hearing()
            .first()
            .map(|held| &held.copy)
            .or(self.subscriber.as_ref())
            .or_else(|| self.copies.first())?;
        let mut rest: Vec<Reader> = Vec::new();
        let mut listed = HashSet::new();

        for Listening { copy, .. } in self.hearing().iter().map(AsRef::as_ref) {
            if !Arc::ptr_eq(first, copy) && listed.insert(address_of(copy)) {
                rest.push(Arc::clone(copy));
            }
        }

        Some((Arc::clone(first), rest))
    }

    // ! the copies nothing holds any more, the first apart, which stays for the manager's life: a
    // program that builds its descriptors anew at each ask would keep a copy an ask. Dropped with
    // nothing locked, their codecs being the application's
    fn spent(&mut self) -> Vec<Reader> {
        let at = self.copies.len().min(1);

        self.copies
            .extract_if(at.., |copy| Arc::strong_count(copy) == 1)
            .collect()
    }
}

// a notification as its router holds it, whichever of its copies asks
fn liked_of(shared: &Arc<NotificationShared>) -> Arc<dyn NotificationLike> {
    let liked: Arc<dyn NotificationLike> = Arc::<NotificationShared>::clone(shared);

    liked
}

impl NotificationLike for NotificationShared {
    fn procedure(&self) -> &Procedure {
        &self.procedure
    }

    fn window(&self) -> Option<u64> {
        self.window
    }

    // the other end forgot the subscription: the callbacks hear nothing more, their registrations
    // have nothing left to take away, and the next asks anew
    fn drop_with(&self, failure: Option<&Failure>) {
        let (leaving, taken) = {
            let mut state = locked(&self.state);

            state.generation = state.generation.saturating_add(1);

            // ! its request asked for those dropped: a registration that joined it would find nothing
            // held. The next waits for it to settle, then asks for itself
            if let Some(settling) = state.registering.take() {
                state.ending = Some(settling);
            }

            state.request = None;

            (state.leaving.take(), core::mem::take(&mut state.listening))
        };

        drop(leaving);
        drop(taken);

        self.manager.dropped.each((
            |listener: &(dyn Fn(&Procedure, Option<&Failure>) + Send + Sync + 'static)| {
                listener(&self.procedure, failure);
            },
            |error: RouterError| self.router.report(&error, None),
        ));
    }

    fn trigger(
        &self,
        payload: Bytes,
    ) -> Result<BoxFuture<Vec<Result<(), Arc<dyn Error + Send + Sync>>>>, RouterError> {
        if !self
            .own
            .upgrade()
            .is_some_and(|own| self.router.has_notification(&liked_of(&own)))
        {
            return Err(RouterError::Other(Arc::new(ProgrammerError::new(format!(
                "{} should not have been triggered",
                self.procedure.procedure_name
            )))));
        }

        // each copy a callback listens by reads it once
        let Some((first, rest)) = locked(&self.state).readers() else {
            return Ok(nothing());
        };
        let reading = |copy| Reading {
            read: self.read_by((&copy, &payload)),
            copy,
        };
        let first = reading(first);
        let others: Vec<_> = rest.into_iter().map(reading).collect();
        let readings = || core::iter::once(&first).chain(&others);
        let Some((copy, read)) =
            readings().find_map(|reading| Some((&reading.copy, reading.read.as_ref().ok()?)))
        else {
            // a notification none reads fails here, the first's failure for the router to report
            for error in others.iter().filter_map(|other| other.read.as_ref().err()) {
                self.router.report(error, None);
            }

            return first.read.map(|_| nothing()).inspect_err(|error| {
                self.trace((Some(error.clone()), None));
            });
        };

        // * nothing cloned while nobody listens to the trace
        if self.manager.is_debugging() {
            self.trace((None, copy.traced(read)));
        }

        for error in readings().filter_map(|reading| reading.read.as_ref().err()) {
            self.router.report(error, None);
        }

        // ! once it is read and traced, never before: one taken away meanwhile, or dropped with its
        // connection, hears nothing more. One registered meanwhile hears it when its copy read it
        let listening = locked(&self.state).hearing().to_vec();
        let by_copy: HashMap<_, _> = others
            .iter()
            .map(|reading| (address_of(&reading.copy), reading))
            .collect();
        // in the order they registered, whichever copy reads for each. One that panics before it
        // gives its future has settled: reported in this turn, the ones after it called
        let settling = listening
            .iter()
            .filter_map(|held| {
                let reading = if Arc::ptr_eq(&first.copy, &held.copy) {
                    &first
                } else {
                    by_copy.get(&address_of(&held.copy))?
                };
                let read = reading.read.as_ref().ok()?;

                caught(("a callback", || (held.call)(read)))
                    .map_err(|panicked| self.router.report(&panicked.into(), None))
                    .ok()
            })
            .collect();

        Ok(Box::pin(settled(settling)))
    }
}

// one copy of a notification, by the codecs it was asked for with: by them its handles write their
// request and read its answer, and it reads the notifications, since a server writes both in the form
// it was asked in
struct NotificationCopy<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> {
    request: Arc<Req>,
    result: Arc<Res>,
    codec: Not,
}

impl<Req, Res, Not> NotificationReader for NotificationCopy<Req, Res, Not>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Not: PayloadCodec,
    Not::Value: Clone + fmt::Debug + Sync,
{
    fn read(&self, payload: &Bytes) -> Result<Read, CodecRefusal> {
        // its codec's panic fails it as its refusal does (spec 17.2, item 3)
        crate::envelope::payloads::decoded(&self.codec, payload)
            .unwrap_or_else(|panicked| Err(crate::envelope::payloads::refusal_saying(&panicked)))
            .map(|value| {
                let read: Read = Box::new(value);

                read
            })
    }

    fn traced(&self, read: &Read) -> Option<Traced> {
        read.downcast_ref::<Not::Value>()
            .map(|value| traced(value.clone()))
    }

    fn in_order(&self, bytes: &Bytes) -> Bytes {
        self.request.in_order(bytes)
    }
}

// what a notification nobody listens to settles to
fn nothing() -> BoxFuture<Vec<CallbackSettled>> {
    Box::pin(async { Vec::new() })
}

// what each callback settled to, in their order, once all have: polled together, so one that waits
// holds back none; a panic as one is polled is its error
async fn settled(settling: Vec<BoxFuture<CallbackSettled>>) -> Vec<CallbackSettled> {
    let mut waiting: Vec<_> = settling
        .into_iter()
        .map(|callback| (caught_future(("a callback", callback)), None))
        .collect();

    core::future::poll_fn(move |context| {
        for (callback, settled) in &mut waiting {
            if settled.is_none()
                && let Poll::Ready(given) = Pin::new(callback).poll(context)
            {
                *settled = Some(given.unwrap_or_else(|panicked| Err(Arc::new(panicked))));
            }
        }

        if waiting.iter().any(|(_, settled)| settled.is_none()) {
            return Poll::Pending;
        }

        Poll::Ready(
            waiting
                .iter_mut()
                .filter_map(|(_, settled)| settled.take())
                .collect(),
        )
    })
    .await
}

/// A registration of a notification's callback: what takes it away.
pub struct NotificationRegistration {
    shared: Arc<NotificationShared>,
    id: u64,
    own: u64,
}

impl fmt::Debug for NotificationRegistration {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NotificationRegistration")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

impl NotificationRegistration {
    /// Takes its callback away; the last out leaves the subscription.
    ///
    /// # Errors
    ///
    /// A [`CallError`] when its router cannot end the subscription.
    pub fn unregister(&self) -> BoxFuture<Result<(), CallError>> {
        let mut state = locked(&self.shared.state);

        // dropped with its connection
        if self.own != state.generation {
            return Box::pin(async { Ok(()) });
        }

        // taken away already
        let Some(taken) = state.take(self.id) else {
            return Box::pin(async { Ok(()) });
        };

        // the last out of every copy marks the notification leaving
        let settling = state.listening.is_empty().then(|| {
            let settling = Arc::new(Settling::default());

            state.ending = Some(Arc::clone(&settling));
            state.request = None;

            settling
        });

        drop(state);
        drop(taken);

        let Some(settling) = settling else {
            return Box::pin(async { Ok(()) });
        };
        let own = Arc::clone(&self.shared);
        let (reply, outcome) = oneshot::channel();

        // * the leave goes as it is made, in a task of its own: its future only waits, and one
        // dropped leaves no registration after it waiting on a leave that never settles
        self.shared.router.cover(Box::pin(async move {
            let left = own.leave().await;

            locked(&own.state).over(&settling);
            settling.settle(left.clone());
            drop(reply.send(left));
        }));

        Box::pin(async move {
            outcome
                .await
                .unwrap_or_else(|_gone| Err(CallError::Disconnected(DISPOSED.to_owned())))
        })
    }
}

/// A notification a client hears, one per procedure: what registers a callback to it.
///
/// Typed by the codecs it was asked for with: two of one procedure, by two copies generated of the
/// same messages, share one subscription, each callback hearing what its own copy reads. The one
/// whose callback subscribes has its request judged by its own rules, and the last callback out
/// leaves by its own `unsubscribe`.
pub struct Notification<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> {
    shared: Arc<NotificationShared>,
    copy: Arc<NotificationCopy<Req, Res, Not>>,
    requester: Request<Arc<Req>, Arc<Res>>,
    unsubscribe: Option<Unsubscribe<Res::Value>>,
}

impl<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> Clone
    for Notification<Req, Res, Not>
{
    fn clone(&self) -> Self {
        Self {
            shared: Arc::clone(&self.shared),
            copy: Arc::clone(&self.copy),
            requester: self.requester.clone(),
            unsubscribe: self.unsubscribe.clone(),
        }
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> fmt::Debug
    for Notification<Req, Res, Not>
{
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Notification")
            .field("procedure", &self.shared.procedure)
            .finish_non_exhaustive()
    }
}

impl<Req, Res, Not> Notification<Req, Res, Not>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Not: PayloadCodec,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
    Not::Value: Clone + fmt::Debug + Sync,
{
    /// Its procedure.
    #[must_use]
    pub fn procedure(&self) -> &Procedure {
        &self.shared.procedure
    }

    /// What its router holds of it, one for every copy of it.
    #[must_use]
    pub fn as_like(&self) -> Arc<dyn NotificationLike> {
        liked_of(&self.shared)
    }

    /// Registers `callback`, listening first: its subscribing call goes with `payload` when no
    /// subscription is held, and the registration waits for it. Those of the same request join it,
    /// whatever their other options. Two requests are the same when they are written to the same bytes,
    /// protobuf's maps in any order. One whose request differs is refused with a
    /// [`CallError::DifferentRequest`], unless it gives [`RegistrationOptions::join_existing`]: take
    /// the callbacks of the first away before you ask for something else.
    ///
    /// # Errors
    ///
    /// A [`CallError`] when the subscribing call is refused, cancelled, disconnected or fails, and
    /// [`CallError::DifferentRequest`] when another request subscribed.
    pub fn register(
        &self,
        payload: Req::Value,
        callback: NotificationCallback<Not::Value>,
        options: &RegistrationOptions,
    ) -> BoxFuture<Result<NotificationRegistration, CallError>> {
        if options
            .credential
            .as_ref()
            .is_some_and(|credential| *credential != RequestCredential::None)
        {
            return Box::pin(async {
                Err(CallError::Refused(ProgrammerError::new(
                    "a registration gives no credential, or none in writing",
                )))
            });
        }

        let copy: Reader = Arc::<NotificationCopy<Req, Res, Not>>::clone(&self.copy);
        // ! written once, before anything is locked or decided: its codec is the application's, and what
        // is compared is what goes
        let written = encoded(&*self.copy.request, &payload);
        let ask = Ask {
            call: Box::new(move |read| match read.downcast_ref::<Not::Value>() {
                Some(value) => callback(value.clone()),
                // its own copy read it, so it is of its type
                None => Box::pin(async { Ok(()) }),
            }),
            written: written.clone().map(|bytes| Written {
                bytes,
                by: Arc::clone(&copy),
            }),
            joins_existing: options.join_existing.unwrap_or(false),
        };
        let (asking, options) = (self.clone(), options.clone());

        self.shared.register((copy, ask), move |notification| {
            let subscribing = Subscribing {
                notification,
                written,
            };

            Box::pin(async move { asking.subscribe(subscribing, (payload, options)).await })
        })
    }

    // * its answer is read by what unsubscribes it alone, this ask's, whichever leaves last
    async fn subscribe(
        &self,
        subscribing: Subscribing,
        (payload, options): (Req::Value, RegistrationOptions),
    ) -> Result<Option<Leaving>, CallError> {
        let (call_id, response) = self
            .requester
            .subscribe_with(payload, (&options, subscribing))
            .map_err(CallError::Refused)?
            .with_call_id()
            .await?;

        Ok(self.unsubscribe.clone().map(|unsubscribe| {
            let leaving: Leaving = Box::new(move || unsubscribe(call_id, response));

            leaving
        }))
    }
}

// how a registration is made, decided as it is: it joins the subscription under way, finds it
// held, or subscribes, once the leave under way settled
enum Way {
    Joins(Arc<Settling>),
    Held,
    Subscribes {
        settling: Arc<Settling>,
        after: Option<Arc<Settling>>,
    },
}

// what names a payload whatever its value: its message, two copies generated of it being two types, or
// the codec Bead makes that reads it
#[derive(PartialEq, Eq)]
enum PayloadName {
    Message(String),
    Codec(TypeId),
}

// what a payload is told apart by: its name where both have one, else its value's type
#[derive(PartialEq, Eq)]
struct PayloadIdentity {
    value: TypeId,
    name: Option<PayloadName>,
}

impl PayloadIdentity {
    fn of<C: PayloadCodec>(codec: &C) -> Self {
        let message = codec.message().map(str::to_owned);

        Self {
            value: TypeId::of::<C::Value>(),
            name: message
                .map(PayloadName::Message)
                .or_else(|| codec.made_by_bead().map(PayloadName::Codec)),
        }
    }

    fn is_named_otherwise(&self, other: &Self) -> bool {
        self.name.is_some() && other.name.is_some() && self.name != other.name
    }

    fn is_same_as(&self, other: &Self) -> bool {
        if self.name.is_some() && other.name.is_some() {
            return self.name == other.name;
        }

        self.value == other.value
    }
}

// a notification's three payloads: its request's, its result's and its own
type Payloads = [PayloadIdentity; 3];

/// A notification a manager made, kept for its life: asked for again, the same is given, or its
/// copy of the codecs asked for.
pub(super) struct Known {
    // each set of payloads it was asked for with
    payloads: Vec<Payloads>,
    shared: Arc<NotificationShared>,
}

impl Known {
    // why another asked for is not this one
    fn refusal_of(
        &self,
        procedure: &Procedure,
        (window, payloads): (Option<u64>, &Payloads),
    ) -> Option<ProgrammerError> {
        let held = self.shared.window;
        let difference = difference_of(&self.shared.procedure, procedure).or_else(|| {
            (held != window).then(|| format!("{}, not {}", window_of(held), window_of(window)))
        });

        if let Some(difference) = difference {
            return Some(ProgrammerError::new(format!(
                "{}/{} is already a notification with {difference}",
                procedure.service_id, procedure.procedure_id
            )));
        }

        let each = |held| Iterator::zip(<[PayloadIdentity]>::iter(held), payloads);
        let are_same = self
            .payloads
            .iter()
            .any(|held| each(held).all(|(held, asked)| held.is_same_as(asked)));
        // ! a codec that names nothing is the same as two of other names, and never makes them one
        let is_another = self
            .payloads
            .iter()
            .any(|held| each(held).any(|(held, asked)| held.is_named_otherwise(asked)));

        (is_another || !are_same).then(|| {
            ProgrammerError::new(format!(
                "{}/{} is already a notification of other payloads",
                procedure.service_id, procedure.procedure_id
            ))
        })
    }
}

// what tells two declarations of one procedure apart
fn difference_of(known: &Procedure, asked: &Procedure) -> Option<String> {
    if known.procedure_kind != asked.procedure_kind {
        return Some(format!(
            "kind {:?}, not {:?}",
            known.procedure_kind, asked.procedure_kind
        ));
    }

    if known.maximum_payload_bytes != asked.maximum_payload_bytes {
        return Some(format!(
            "maximumPayloadBytes {:?}, not {:?}",
            known.maximum_payload_bytes, asked.maximum_payload_bytes
        ));
    }

    if known.procedure_name != asked.procedure_name {
        return Some(format!(
            "procedureName {}, not {}",
            known.procedure_name, asked.procedure_name
        ));
    }

    if known.service_revision != asked.service_revision {
        return Some(format!(
            "serviceRevision {}, not {}",
            known.service_revision, asked.service_revision
        ));
    }

    (known.deprecation != asked.deprecation).then(|| "another deprecation".to_owned())
}

fn window_of(window: Option<u64>) -> String {
    window.map_or_else(
        || "no window".to_owned(),
        |window| format!("window {window}"),
    )
}

// the notification of `procedure`, one per procedure: asked for again, the same is given, by its copy
// of the codecs asked for, with the rules and the `unsubscribe` of that ask
pub(super) fn notification_of<Req, Res, Not>(
    manager: &ServiceManager,
    (procedure, dependencies): (&Procedure, NotificationDependencies<Req, Res, Not>),
) -> Result<Notification<Req, Res, Not>, ProgrammerError>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Not: PayloadCodec,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
    Not::Value: Clone + fmt::Debug + Sync,
{
    // * the side first, then spec 16.10's reasons for its way, before the manager's own reasons
    manager.checked((procedure, Maker::Notification))?;

    let key = (procedure.service_id, procedure.procedure_id);
    let window = dependencies.window;
    let payloads = [
        PayloadIdentity::of(&dependencies.request),
        PayloadIdentity::of(&dependencies.result),
        PayloadIdentity::of(&dependencies.notification),
    ];
    // ! one lock from the look to the insertion, so two first asks at once are given one
    // notification. No codec is cloned nor dropped under it: what is not taken goes with the
    // arguments, after it, since a codec is the application's code
    let mut notifications = locked(&manager.notifications);
    let known = notifications.get(&key);

    if let Some(refusal) = known.and_then(|known| known.refusal_of(procedure, (window, &payloads)))
    {
        return Err(refusal);
    }

    let copied = known.and_then(|known| copy_of(&known.shared, &dependencies));

    if window == Some(0) {
        return Err(ProgrammerError::new(
            "a window is a whole number above 0, not 0",
        ));
    }

    // its subscribing request is a requester of the procedure, declared as it is made
    let series = manager.inner.port.declare_requester(procedure)?;
    // ! the codecs not taken are dropped with the arguments, never here, under the lock
    let (copy, is_new) = match copied {
        Some(copy) => (copy, false),
        None => (
            Arc::new(NotificationCopy {
                request: Arc::new(dependencies.request),
                result: Arc::new(dependencies.result),
                codec: dependencies.notification,
            }),
            true,
        ),
    };
    let requester = Request {
        shared: Arc::new(RequestShared {
            manager: Arc::clone(&manager.inner),
            procedure: procedure.clone(),
            dependencies: RequestDependencies {
                request: Arc::clone(&copy.request),
                result: Arc::clone(&copy.result),
                validate: dependencies.validate,
                fail_fast: dependencies.fail_fast,
            },
            series,
            call_type: DebugType::Request,
        }),
    };
    let unsubscribe = dependencies.unsubscribe;
    let shared = known.map_or_else(
        || {
            Arc::new_cyclic(|own| NotificationShared {
                manager: Arc::clone(&manager.inner),
                router: Arc::clone(&manager.inner.port),
                procedure: procedure.clone(),
                window,
                state: Mutex::new(State {
                    copies: Vec::new(),
                    listening: Vec::new(),
                    subscriber: None,
                    next: 1,
                    request: None,
                    registering: None,
                    ending: None,
                    leaving: None,
                    generation: 0,
                }),
                own: Weak::clone(own),
            })
        },
        |known| Arc::clone(&known.shared),
    );

    if !is_new {
        return Ok(Notification {
            shared,
            copy,
            requester,
            unsubscribe,
        });
    }

    let read: Reader = Arc::<NotificationCopy<Req, Res, Not>>::clone(&copy);

    let spent = {
        let mut state = locked(&shared.state);
        let spent = state.spent();

        state.copies.push(read);

        spent
    };

    let known = notifications.entry(key).or_insert_with(|| Known {
        payloads: Vec::new(),
        shared: Arc::clone(&shared),
    });

    if !known.payloads.contains(&payloads) {
        known.payloads.push(payloads);
    }

    drop(notifications);
    drop(spent);

    Ok(Notification {
        shared,
        copy,
        requester,
        unsubscribe,
    })
}

// the copy of a notification made for the codecs asked for, when one was. ! Of their types is not
// enough: one type serves every schema of a message, or every form an application's codec holds
fn copy_of<Req, Res, Not>(
    shared: &Arc<NotificationShared>,
    asked: &NotificationDependencies<Req, Res, Not>,
) -> Option<Arc<NotificationCopy<Req, Res, Not>>>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Not: PayloadCodec,
{
    locked(&shared.state).copies.iter().find_map(|copy| {
        let copy: Arc<dyn Any + Send + Sync> = Arc::<dyn NotificationReader>::clone(copy);

        Arc::downcast::<NotificationCopy<Req, Res, Not>>(copy)
            .ok()
            .filter(|copy| {
                asked.request.is_same_codec(&copy.request)
                    && asked.result.is_same_codec(&copy.result)
                    && asked.notification.is_same_codec(&copy.codec)
            })
    })
}
