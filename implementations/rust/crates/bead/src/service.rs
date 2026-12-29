//! The service layer: a service's procedures as typed descriptors, one value each — its procedure,
//! who may call it, the failures it answers and its payloads' codecs — its failures as a catalogue,
//! the server of one service, its resolvers registered by descriptor, offered on one server, and
//! its client side, over one client.

use core::any::Any;
use core::fmt;
use core::num::NonZeroU16;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::client::Client;
use crate::credentials::admissions::{BeforeRequest, CALL_IN_NO_SESSION, require_session};
use crate::debug::metrics::ProcedureSeries;
use crate::envelope::constants::{ProcedureKind, ProtocolCode, RouterSide};
use crate::envelope::payloads::PayloadCodec;
use crate::failures::errors::{CallError, ProgrammerError};
use crate::failures::failure::{Failure, ProcedureAddress};
use crate::router::core::{AdmissionRequest, Batch, Registration};
use crate::server::Server;
use crate::service::identity::Procedure;
use crate::service::manager::{
    CommandRequester, Lookup, Notification, NotificationDependencies,
    NotificationResolverDependencies, NotificationResolverOf, Notifier, Request,
    RequestDependencies, RequestResolverDependencies, ResolverCallback, ServiceManagerClient,
    Validate,
};
use crate::transport::ClientTransport;

pub(crate) mod generated_code;
pub(crate) mod identity;
pub(crate) mod manager;
#[cfg(test)]
mod tests;

// ── Failures ─────────────────────────────────────────────────────────────────────────────────

/// A failure a service lists: its name and its code (spec 9.5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ListedFailure {
    name: &'static str,
    code: NonZeroU16,
}

impl ListedFailure {
    /// The failure `name`, of `code`.
    #[must_use]
    pub const fn new(name: &'static str, code: NonZeroU16) -> Self {
        Self { name, code }
    }

    /// Its name.
    #[must_use]
    pub const fn name(&self) -> &'static str {
        self.name
    }

    /// Its code.
    #[must_use]
    pub const fn code(&self) -> u16 {
        self.code.get()
    }

    /// The failure a resolver answers, saying `detail`.
    #[must_use]
    pub fn of(&self, detail: &str) -> Failure {
        Failure::application(self.code, detail)
    }
}

/// A service's failures, as a catalogue of names and their codes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailureCatalogue {
    service_id: u16,
    failures: Vec<ListedFailure>,
}

/// The catalogue of `failures`, of the service `service_id`.
///
/// # Errors
///
/// A [`ProgrammerError`] for a service's id of 0, or two failures of one code.
pub fn failures_of(
    service_id: u16,
    failures: &[ListedFailure],
) -> Result<FailureCatalogue, ProgrammerError> {
    if service_id == 0 {
        return Err(ProgrammerError::new(
            "a service's id is a whole number from 1 to 65535, not 0",
        ));
    }

    let mut named: BTreeMap<u16, &'static str> = BTreeMap::new();

    for failure in failures {
        if let Some(other) = named.insert(failure.code.get(), failure.name) {
            return Err(ProgrammerError::new(format!(
                "{} and {other} are both failure {}",
                failure.name, failure.code
            )));
        }
    }

    Ok(FailureCatalogue {
        service_id,
        failures: failures.to_vec(),
    })
}

impl FailureCatalogue {
    /// Its service's id.
    #[must_use]
    pub const fn service_id(&self) -> u16 {
        self.service_id
    }

    /// Its failures.
    #[must_use]
    pub fn failures(&self) -> &[ListedFailure] {
        &self.failures
    }

    /// Whether `error` is the failure `listed` of this service, as its caller hears it.
    #[must_use]
    pub fn is(&self, error: &CallError, listed: &ListedFailure) -> bool {
        matches!(error, CallError::Failure(failure)
            if failure.is_application()
                && failure.code() == listed.code
                && failure.procedure().is_some_and(|address| address.service_id == self.service_id))
    }
}

// ── Descriptors ──────────────────────────────────────────────────────────────────────────────

/// Who may call a procedure: anybody, a call with a session, a hook of its server's by name, or two
/// rules or more, asked in their order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum AdmissionRule {
    /// Anybody.
    None,
    /// A call with a session.
    Session,
    /// The hook of this name its server's options give.
    Hook(&'static str),
    /// Two rules or more, each once, asked in their order: the first that refuses answers, with its
    /// own code and its own detail, and none after it is asked (spec 9.2, step 6).
    AllOf(&'static [ListedAdmissionRule]),
}

/// One rule of an admission of several: a call with a session, or a hook of its server's by name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum ListedAdmissionRule {
    /// A call with a session.
    Session,
    /// The hook of this name its server's options give.
    Hook(&'static str),
}

impl AdmissionRule {
    // the rules it asks, in their order; none for anybody
    fn rules(self) -> Vec<ListedAdmissionRule> {
        match self {
            Self::None => Vec::new(),
            Self::Session => vec![ListedAdmissionRule::Session],
            Self::Hook(name) => vec![ListedAdmissionRule::Hook(name)],
            Self::AllOf(rules) => rules.to_vec(),
        }
    }

    // the hooks it asks, in their order
    fn hooks(self) -> impl Iterator<Item = &'static str> {
        self.rules().into_iter().filter_map(|rule| match rule {
            ListedAdmissionRule::Session => None,
            ListedAdmissionRule::Hook(name) => Some(name),
        })
    }

    // whether it is a rule: each hook of a name, and an `AllOf` of two rules at least, each once
    fn is_rule(self) -> bool {
        let rules = self.rules();
        let is_listed_once = rules
            .iter()
            .enumerate()
            .all(|(at, rule)| !rules.iter().take(at).any(|earlier| earlier == rule));

        self.hooks().all(|name| !name.is_empty())
            && (!matches!(self, Self::AllOf(_)) || (rules.len() > 1 && is_listed_once))
    }
}

/// What a descriptor is made of: its procedure, who may call it, the failures it lists, its
/// codecs and its rules.
pub struct DescriptorInit<Req: PayloadCodec, Res: PayloadCodec> {
    /// Its procedure.
    pub procedure: Procedure,
    /// Who may call it.
    pub admission: AdmissionRule,
    /// The failures it answers.
    pub failures: Vec<ListedFailure>,
    /// The request's codec.
    pub request: Req,
    /// The result's codec.
    pub result: Res,
    /// The rules its request is judged by.
    pub validate: Option<Validate<Req::Value>>,
}

impl<Req: PayloadCodec, Res: PayloadCodec> fmt::Debug for DescriptorInit<Req, Res> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DescriptorInit")
            .field("procedure", &self.procedure)
            .field("admission", &self.admission)
            .field("failures", &self.failures)
            .finish_non_exhaustive()
    }
}

/// A procedure, described: what serves and calls it reads it.
pub struct Descriptor<Req: PayloadCodec, Res: PayloadCodec> {
    init: Arc<DescriptorInit<Req, Res>>,
}

impl<Req: PayloadCodec, Res: PayloadCodec> Clone for Descriptor<Req, Res> {
    fn clone(&self) -> Self {
        Self {
            init: Arc::clone(&self.init),
        }
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec> fmt::Debug for Descriptor<Req, Res> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Descriptor")
            .field("procedure", &self.init.procedure)
            .field("admission", &self.init.admission)
            .finish_non_exhaustive()
    }
}

/// A procedure that notifies, described, with its notification's codec.
pub struct NotifyingDescriptor<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> {
    descriptor: Descriptor<Req, Res>,
    notification: Arc<Not>,
}

impl<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> Clone
    for NotifyingDescriptor<Req, Res, Not>
{
    fn clone(&self) -> Self {
        Self {
            descriptor: self.descriptor.clone(),
            notification: Arc::clone(&self.notification),
        }
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> fmt::Debug
    for NotifyingDescriptor<Req, Res, Not>
{
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NotifyingDescriptor")
            .field("descriptor", &self.descriptor)
            .finish_non_exhaustive()
    }
}

fn describe<Req: PayloadCodec, Res: PayloadCodec>(
    mut init: DescriptorInit<Req, Res>,
    kind: ProcedureKind,
) -> Result<Descriptor<Req, Res>, ProgrammerError> {
    let name = &init.procedure.procedure_name;

    if let Some(stated) = init.procedure.procedure_kind
        && stated != kind
    {
        return Err(ProgrammerError::new(format!(
            "{name} is of kind {}, not {}",
            stated.as_str(),
            kind.as_str()
        )));
    }

    if !init.admission.is_rule() {
        return Err(ProgrammerError::new(format!(
            "{name}'s admission is none, session, a hook by name, or an allOf of two or more of the last two, each once"
        )));
    }

    init.procedure.procedure_kind = Some(kind);

    Ok(Descriptor {
        init: Arc::new(init),
    })
}

/// A request's descriptor: a procedure that answers.
///
/// # Errors
///
/// A [`ProgrammerError`] for a procedure of another kind, or a hook of no name.
pub fn request_of<Req: PayloadCodec, Res: PayloadCodec>(
    init: DescriptorInit<Req, Res>,
) -> Result<Descriptor<Req, Res>, ProgrammerError> {
    describe(init, ProcedureKind::Request)
}

/// A notifying request's descriptor, with its notification's codec.
///
/// # Errors
///
/// A [`ProgrammerError`] for a procedure of another kind, or a hook of no name.
pub fn notifying_of<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec>(
    init: DescriptorInit<Req, Res>,
    notification: Not,
) -> Result<NotifyingDescriptor<Req, Res, Not>, ProgrammerError> {
    Ok(NotifyingDescriptor {
        descriptor: describe(init, ProcedureKind::Notifies)?,
        notification: Arc::new(notification),
    })
}

/// A command's descriptor: a call of the server's own, to a client.
///
/// # Errors
///
/// A [`ProgrammerError`] for a procedure of another kind, or a hook of no name.
pub fn command_of<Req: PayloadCodec, Res: PayloadCodec>(
    init: DescriptorInit<Req, Res>,
) -> Result<Descriptor<Req, Res>, ProgrammerError> {
    describe(init, ProcedureKind::Command)
}

impl<Req: PayloadCodec, Res: PayloadCodec> Descriptor<Req, Res> {
    /// Its procedure, its kind stated.
    #[must_use]
    pub fn procedure(&self) -> &Procedure {
        &self.init.procedure
    }

    /// Who may call it.
    #[must_use]
    pub fn admission(&self) -> AdmissionRule {
        self.init.admission
    }

    /// The failures it answers.
    #[must_use]
    pub fn failures(&self) -> &[ListedFailure] {
        &self.init.failures
    }

    /// The request's codec.
    #[must_use]
    pub fn request(&self) -> &Req {
        &self.init.request
    }

    /// The result's codec.
    #[must_use]
    pub fn result(&self) -> &Res {
        &self.init.result
    }

    /// Whether its request is judged by rules.
    #[must_use]
    pub fn validates(&self) -> bool {
        self.init.validate.is_some()
    }

    /// The rules its request is judged by, where it has some: what a player of the verdicts and
    /// the differential's testee judge a request by, as the C# side's `Bindings.Validate`.
    #[must_use]
    pub fn validate(&self) -> Option<&Validate<Req::Value>> {
        self.init.validate.as_ref()
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> NotifyingDescriptor<Req, Res, Not> {
    /// The descriptor of its request.
    #[must_use]
    pub const fn descriptor(&self) -> &Descriptor<Req, Res> {
        &self.descriptor
    }

    /// The notification's codec.
    #[must_use]
    pub fn notification(&self) -> &Not {
        &self.notification
    }
}

// ── The server of one service ────────────────────────────────────────────────────────────────

/// A hook a procedure is admitted by: whether a request may reach it, and what a refusal says.
#[derive(Clone)]
pub struct AdmissionHook {
    /// Whether a request may reach its procedure.
    pub admits: Arc<dyn Fn(&AdmissionRequest) -> bool + Send + Sync>,
    /// What a refusal says.
    pub detail: Option<String>,
}

impl fmt::Debug for AdmissionHook {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AdmissionHook")
            .field("detail", &self.detail)
            .finish_non_exhaustive()
    }
}

/// How a service's server is built.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct ServiceServerOptions {
    /// The hooks its procedures are admitted by, by name: none when no procedure names a hook, and
    /// refused as the server is built when one does and finds none.
    pub admissions: Option<BTreeMap<&'static str, AdmissionHook>>,
    /// Whether its rules stop at the first violation: `false` when none.
    pub fail_fast: Option<bool>,
    /// Whether its commands judge their requests by their rules: `false` when none.
    pub validates: Option<bool>,
}

// what a requester or a notifier is, kept by its procedure's address and found again by its type
type Made = Arc<dyn Any + Send + Sync>;

// a command's requester, given the series its declaration made
type Declared = Box<dyn FnOnce(Option<ProcedureSeries>) -> Made + Send>;

// what makes a command's requester as its service is offered, all but its declaration
type CommandMaker =
    Arc<dyn Fn(&Server, (bool, bool)) -> Result<Declared, ProgrammerError> + Send + Sync>;

// what makes a resolver for the server offered, which the offer registers, and its notifier, when it
// notifies
type Binder = Box<
    dyn FnOnce(&Server, &Bound) -> Result<(Registration, Option<Made>), ProgrammerError> + Send,
>;

// how a client side makes what calls a procedure its server answers
#[derive(Clone, Copy)]
struct Making {
    validates: bool,
    fail_fast: bool,
    // the window of its notification, when it notifies: none, unpaced
    window: Option<u64>,
}

// what a client side made of a procedure its server answers: its requester, and its notification
// when it notifies
struct ClientMade {
    requester: Made,
    notification: Option<Made>,
}

// what makes a requester of a procedure its server answers, and its notification, as a client side
// is built
type ClientMaker =
    Arc<dyn Fn(&ServiceManagerClient, Making) -> Result<ClientMade, ProgrammerError> + Send + Sync>;

// what a requester of `init`'s procedure reads, writes and judges by: its rules when it validates
fn requester_dependencies<Req: PayloadCodec + Clone, Res: PayloadCodec + Clone>(
    init: &DescriptorInit<Req, Res>,
    (validates, fail_fast): (bool, bool),
) -> RequestDependencies<Req, Res> {
    RequestDependencies {
        request: init.request.clone(),
        result: init.result.clone(),
        validate: if validates {
            init.validate.clone()
        } else {
            None
        },
        fail_fast,
    }
}

/// A procedure of a service, as its server and its client side are told it: its descriptor, its
/// types set aside.
#[derive(Clone)]
pub struct ServiceProcedure {
    procedure: Procedure,
    descriptor: Made,
    admission: AdmissionRule,
    // whether its descriptor is a notifying one, whose subscription its client makes
    notifies: bool,
    command: Option<CommandMaker>,
    client: Option<ClientMaker>,
}

impl fmt::Debug for ServiceProcedure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ServiceProcedure")
            .field("procedure", &self.procedure)
            .field("admission", &self.admission)
            .field("notifies", &self.notifies)
            .finish_non_exhaustive()
    }
}

/// The procedure a descriptor describes: a request, whose requester a client side makes as it is
/// built, or a command, whose requester its server makes as it is offered.
impl<Req, Res> From<&Descriptor<Req, Res>> for ServiceProcedure
where
    Req: PayloadCodec + Clone,
    Res: PayloadCodec + Clone,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
{
    fn from(descriptor: &Descriptor<Req, Res>) -> Self {
        let is_command = descriptor.procedure().procedure_kind == Some(ProcedureKind::Command);
        let command = is_command.then(|| {
            let descriptor = descriptor.clone();
            let maker: CommandMaker = Arc::new(move |server: &Server, judging: (bool, bool)| {
                let init = &descriptor.init;
                let declared = server
                    .services()
                    .manager
                    .command_to_declare(&init.procedure, requester_dependencies(init, judging))?;
                let declared: Declared = Box::new(move |series| Arc::new(declared(series)));

                Ok(declared)
            });

            maker
        });
        let client = (!is_command).then(|| {
            let descriptor = descriptor.clone();
            let maker: ClientMaker =
                Arc::new(move |services: &ServiceManagerClient, making: Making| {
                    let init = &descriptor.init;
                    let requester = services.get_request(
                        &init.procedure,
                        requester_dependencies(init, (making.validates, making.fail_fast)),
                    )?;

                    Ok(ClientMade {
                        requester: Arc::new(requester),
                        notification: None,
                    })
                });

            maker
        });

        Self {
            procedure: descriptor.procedure().clone(),
            descriptor: Arc::<DescriptorInit<Req, Res>>::clone(&descriptor.init),
            admission: descriptor.admission(),
            notifies: false,
            command,
            client,
        }
    }
}

/// The procedure a notifying descriptor describes: its requester and its notification a client
/// side makes as it is built.
impl<Req, Res, Not> From<&NotifyingDescriptor<Req, Res, Not>> for ServiceProcedure
where
    Req: PayloadCodec + Clone,
    Res: PayloadCodec + Clone,
    Not: PayloadCodec + Clone,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
    Not::Value: Clone + fmt::Debug + Sync,
{
    fn from(descriptor: &NotifyingDescriptor<Req, Res, Not>) -> Self {
        let notifying = descriptor.clone();
        let client: ClientMaker =
            Arc::new(move |services: &ServiceManagerClient, making: Making| {
                let init = &notifying.descriptor.init;
                let judging = (making.validates, making.fail_fast);
                let requester =
                    services.get_request(&init.procedure, requester_dependencies(init, judging))?;
                // * the notification's subscribing call is a requester of its own procedure,
                // judged as the requester is
                let notification = services.get_notification(
                    &init.procedure,
                    NotificationDependencies {
                        window: making.window,
                        ..NotificationDependencies::new(
                            requester_dependencies(init, judging),
                            (*notifying.notification).clone(),
                        )
                    },
                )?;

                Ok(ClientMade {
                    requester: Arc::new(requester),
                    notification: Some(Arc::new(notification)),
                })
            });

        Self {
            procedure: descriptor.descriptor.procedure().clone(),
            descriptor: Arc::<DescriptorInit<Req, Res>>::clone(&descriptor.descriptor.init),
            admission: descriptor.descriptor.admission(),
            notifies: true,
            command: None,
            client: Some(client),
        }
    }
}

impl ServiceProcedure {
    /// Its procedure.
    #[must_use]
    pub const fn procedure(&self) -> &Procedure {
        &self.procedure
    }

    /// Whether it notifies: its descriptor a notifying one.
    #[cfg(feature = "transcoding")]
    pub(crate) const fn notifies(&self) -> bool {
        self.notifies
    }
}

// refused, the first at fault in the list's order: the second of two procedures at one address,
// whatever their names and their kinds, and one descriptor given twice; one of another service id
// than the first's; and one of a name another holds (spec 16.6, 16.7)
fn check_procedures(procedures: &[ServiceProcedure]) -> Result<(), ProgrammerError> {
    let mut held = BTreeMap::new();
    let mut names = BTreeMap::new();

    for (index, ServiceProcedure { procedure, .. }) in procedures.iter().enumerate() {
        let address = procedure.address();
        let name = procedure.procedure_name.as_str();

        if let Some(holder) = held.insert(address, name) {
            return Err(ProgrammerError::new(format!(
                "{name} is at {}/{}, where the service holds {holder} already",
                address.service_id, address.procedure_id
            )));
        }

        let before = procedures.iter().map(|known| &known.procedure).take(index);
        let folded = name.to_ascii_lowercase();
        // * those before it are all of the first's service id
        let other = before
            .clone()
            .next()
            .filter(|first| first.service_id != address.service_id)
            .or_else(|| names.get(&folded).copied());
        let Some(other) = other else {
            names.insert(folded, procedure);

            continue;
        };

        // ! an identity at fault is told by its own reason (spec 16.10): service 0 is no second service
        for declared in before.chain([procedure]) {
            identity::check_declaration(declared)?;
        }

        let rule = if other.service_id == address.service_id {
            "a name has one address"
        } else {
            "a service has one id"
        };

        return Err(ProgrammerError::new(format!(
            "{name} is at {}/{}, where the service holds {} at {}/{}: {rule}",
            address.service_id,
            address.procedure_id,
            other.procedure_name,
            other.service_id,
            other.procedure_id
        )));
    }

    Ok(())
}

#[derive(Clone)]
struct Bound {
    hooks: BTreeMap<&'static str, AdmissionHook>,
    fail_fast: bool,
}

// where a service stands with the one server it is offered on
enum Offer {
    // not offered yet: a resolver given is kept
    Awaited,
    // ! being offered: a resolver given meanwhile joins the offer, which it would escape registered
    // alone
    Underway,
    On(Server),
    // refused, and offered no more
    Refused,
}

struct Inner {
    procedures: Vec<ServiceProcedure>,
    bound: Bound,
    validates: bool,
    // each resolver registered, by its procedure's address, in the order registered. ! It is moved
    // to the server offered, since it may hold what this service sends, which holds this service
    binders: Vec<(ProcedureAddress, Option<Binder>)>,
    offer: Offer,
    // ! by address, never by name: two spellings may be one name (spec 16.6), which no map's key folds
    commands: BTreeMap<ProcedureAddress, Made>,
    notifiers: BTreeMap<ProcedureAddress, Made>,
}

impl Inner {
    // the resolvers given and not yet made for a server, taken out
    fn given(&mut self) -> Vec<(ProcedureAddress, Binder)> {
        self.binders
            .iter_mut()
            .filter_map(|(address, binder)| Some((*address, binder.take()?)))
            .collect()
    }

    // ! registered with this service's lock held: a call answered at once finds its commands and its
    // notifiers made, and no resolver given meanwhile goes in alone. The lock is never asked for
    // under the table's or the registry's
    fn register(
        &mut self,
        server: &Server,
        offering: &mut Offering,
    ) -> Result<(), ProgrammerError> {
        // * refused, unless the whole of it is registered
        self.offer = Offer::Refused;

        let series = server.router().register_all(&offering.batch)?;

        for ((address, declared), series) in offering.commands.drain(..).zip(series) {
            self.commands.insert(address, declared(series));
        }

        self.notifiers.extend(offering.notifiers.drain(..));
        self.offer = Offer::On(server.clone());

        Ok(())
    }
}

// what an offer makes before it registers anything, up to what refuses to be made
#[derive(Default)]
struct Offering {
    batch: Batch,
    commands: Vec<(ProcedureAddress, Declared)>,
    notifiers: Vec<(ProcedureAddress, Made)>,
}

impl Offering {
    fn make_commands(
        &mut self,
        server: &Server,
        (procedures, judging): (&[ServiceProcedure], (bool, bool)),
    ) {
        for described in procedures {
            let Some(make) = &described.command else {
                continue;
            };

            match make(server, judging) {
                Ok(declared) => {
                    self.batch.requesters.push(described.procedure.clone());
                    self.commands
                        .push((described.procedure.address(), declared));
                }
                Err(refused) => {
                    self.batch.refused = Some(refused);

                    return;
                }
            }
        }
    }

    fn make_resolvers(
        &mut self,
        server: &Server,
        (binders, bound): (Vec<(ProcedureAddress, Binder)>, &Bound),
    ) {
        for (address, binder) in binders {
            if self.batch.refused.is_some() {
                return;
            }

            match binder(server, bound) {
                Ok((registration, notifier)) => {
                    self.batch.registrations.push(registration);
                    self.notifiers
                        .extend(notifier.map(|notifier| (address, notifier)));
                }
                Err(refused) => self.batch.refused = Some(refused),
            }
        }
    }
}

// ! an offer that unwinds, an application's codec panicking as it is copied, spends its service as one
// refused does: left under way, it would take each resolver given after, keep it and register none
struct Unwinding<'service>(&'service ServiceServer);

impl Drop for Unwinding<'_> {
    fn drop(&mut self) {
        let given = {
            let mut inner = locked(&self.0.inner);

            if !matches!(inner.offer, Offer::Underway) {
                return;
            }

            inner.offer = Offer::Refused;
            inner.given()
        };

        // * dropped with the lock let go of, as a refusal drops them
        drop((given, self.0.unneeded_hooks()));
    }
}

/// The server of one service: its resolvers registered by descriptor, offered on one server, its
/// commands made and its notifications sent there.
#[derive(Clone)]
pub struct ServiceServer {
    inner: Arc<Mutex<Inner>>,
}

impl fmt::Debug for ServiceServer {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ServiceServer")
            .finish_non_exhaustive()
    }
}

fn locked(inner: &Mutex<Inner>) -> MutexGuard<'_, Inner> {
    inner.lock().unwrap_or_else(PoisonError::into_inner)
}

// a handle's lookup in its service's maps: what the offer, or the registration of its resolver, made
// of its procedure, by its address, which the service holds once
struct Looking {
    inner: Arc<Mutex<Inner>>,
    address: ProcedureAddress,
    // whether it looks among the commands, or the notifiers
    is_command: bool,
}

impl<Given: Clone + Send + Sync + 'static> Lookup<Given> for Looking {
    fn current(&self) -> Option<Given> {
        let inner = locked(&self.inner);
        let made = if self.is_command {
            &inner.commands
        } else {
            &inner.notifiers
        };

        made.get(&self.address)
            .and_then(|made| made.downcast_ref::<Given>())
            .cloned()
    }
}

// the admission of `hook`, which its contract names `name`, refusing ACCESS_DENIED with its detail
fn admission_of_hook((name, hook): (&'static str, &AdmissionHook)) -> BeforeRequest {
    let admits = Arc::clone(&hook.admits);
    let denied = Failure::protocol(ProtocolCode::ACCESS_DENIED, RouterSide::Server);
    let refusal = match &hook.detail {
        Some(detail) => denied.saying(detail.clone()),
        None => denied,
    };

    BeforeRequest::new(
        move |request: &AdmissionRequest| admits(request),
        Some(refusal),
    )
    .of_hook(name)
}

// the admission a procedure's rule asks: a session's, a hook's, or several in their order
fn admission_of(
    admission: AdmissionRule,
    bound: &Bound,
) -> Result<Option<BeforeRequest>, ProgrammerError> {
    let rules = admission
        .rules()
        .into_iter()
        .map(|rule| match rule {
            ListedAdmissionRule::Session => Ok(require_session()),
            // ! never passed over: a hook let go of would leave its procedure open to every request
            ListedAdmissionRule::Hook(name) => bound
                .hooks
                .get(name)
                .map(|hook| admission_of_hook((name, hook)))
                .ok_or_else(|| {
                    ProgrammerError::new(format!("the hook {name} is not its service's to ask"))
                }),
        })
        .collect::<Result<_, _>>()?;

    Ok(BeforeRequest::in_order(rules))
}

// what a request's resolver is made of, and the codes its procedure lists
type Answering<Req, Res> = (RequestResolverDependencies<Req, Res>, Arc<[u16]>);

fn dependencies_of<Req: PayloadCodec + Clone, Res: PayloadCodec + Clone>(
    descriptor: &Descriptor<Req, Res>,
    bound: &Bound,
) -> Result<Answering<Req, Res>, ProgrammerError> {
    let init = &descriptor.init;

    Ok((
        RequestResolverDependencies {
            request: init.request.clone(),
            result: init.result.clone(),
            before_request: admission_of(init.admission, bound)?,
            validate: init.validate.clone(),
            fail_fast: bound.fail_fast,
        },
        init.failures.iter().map(ListedFailure::code).collect(),
    ))
}

impl ServiceServer {
    /// The server of the service of `procedures`.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for two procedures at one address, of two service ids or of one name
    /// (spec 16.6); then for a hook a procedure names that the options do not give, or one given that
    /// no procedure names.
    pub fn new(
        procedures: Vec<ServiceProcedure>,
        options: &ServiceServerOptions,
    ) -> Result<Self, ProgrammerError> {
        check_procedures(&procedures)?;

        let given = options.admissions.clone().unwrap_or_default();
        let mut named: Vec<&'static str> = Vec::new();

        for described in &procedures {
            for hook in described.admission.hooks() {
                if !given.contains_key(hook) {
                    return Err(ProgrammerError::new(format!(
                        "{} is admitted by the hook {hook}, which the options do not give",
                        described.procedure.procedure_name
                    )));
                }

                named.push(hook);
            }
        }

        if let Some(unnamed) = given.keys().find(|name| !named.contains(name)) {
            return Err(ProgrammerError::new(format!(
                "the hook {unnamed} is given, and no procedure names it"
            )));
        }

        Ok(Self {
            inner: Arc::new(Mutex::new(Inner {
                procedures,
                bound: Bound {
                    hooks: given,
                    fail_fast: options.fail_fast.unwrap_or(false),
                },
                validates: options.validates.unwrap_or(false),
                binders: Vec::new(),
                offer: Offer::Awaited,
                commands: BTreeMap::new(),
                notifiers: BTreeMap::new(),
            })),
        })
    }

    // a resolver of `procedure`, registered now on the server offered, or once it is
    fn add(
        &self,
        (procedure, kind, descriptor): (&Procedure, ProcedureKind, &Made),
        binder: Binder,
    ) -> Result<(), ProgrammerError> {
        let address = procedure.address();
        let (server, bound) = {
            let mut inner = locked(&self.inner);
            let is_answered = inner.procedures.iter().any(|known| {
                Arc::ptr_eq(&known.descriptor, descriptor)
                    && known.procedure.procedure_kind == Some(kind)
            });

            if !is_answered {
                return Err(ProgrammerError::new(format!(
                    "{} is no procedure this service's server answers",
                    procedure.procedure_name
                )));
            }

            if matches!(inner.offer, Offer::Refused) {
                return Err(ProgrammerError::new(format!(
                    "{} is given to a service whose offer was refused",
                    procedure.procedure_name
                )));
            }

            if inner.binders.iter().any(|(held, _)| *held == address) {
                return Err(ProgrammerError::new(format!(
                    "{} is already a registered resolver",
                    procedure.procedure_name
                )));
            }

            let Offer::On(server) = &inner.offer else {
                inner.binders.push((address, Some(binder)));

                return Ok(());
            };

            (server.clone(), inner.bound.clone())
        };
        let (registration, mut notifier) = binder(&server, &bound)?;
        let batch = Batch {
            registrations: vec![registration],
            ..Batch::default()
        };
        // ! the notifier of a resolver refused is dropped with this lock let go of, as the batch is:
        // its codec's drop is the application's code, which may ask this service
        let registered = {
            let mut inner = locked(&self.inner);

            // ! kept behind its registration: one its server refuses is kept by neither
            server.router().register_all(&batch).map(|_series| {
                inner.binders.push((address, None));

                if let Some(notifier) = notifier.take() {
                    inner.notifiers.insert(address, notifier);
                }
            })
        };

        drop(self.unneeded_hooks());

        registered
    }

    /// Registers `callback` as the resolver of `descriptor`'s procedure, on the server offered, or
    /// once it is.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a procedure of no request of this service, one registered already,
    /// or one its server refuses.
    pub fn on<Req, Res>(
        &self,
        descriptor: &Descriptor<Req, Res>,
        callback: ResolverCallback<Req, Res>,
    ) -> Result<(), ProgrammerError>
    where
        Req: PayloadCodec + Clone,
        Res: PayloadCodec + Clone,
        Req::Value: Clone + fmt::Debug + Sync,
        Res::Value: Clone + fmt::Debug + Sync,
    {
        let procedure = descriptor.procedure().clone();
        let identity: Made = Arc::<DescriptorInit<Req, Res>>::clone(&descriptor.init);
        let descriptor = descriptor.clone();
        let binder: Binder = Box::new(move |server: &Server, bound: &Bound| {
            let (dependencies, listed) = dependencies_of(&descriptor, bound)?;
            let registration = server
                .services()
                .get_request_resolver(descriptor.procedure(), dependencies)?
                .registration((callback, Some(listed)), false);

            Ok((registration, None))
        });

        self.add((&procedure, ProcedureKind::Request, &identity), binder)
    }

    /// Registers `callback` as the resolver of `descriptor`'s procedure that notifies.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a procedure of no notifying request of this service, one
    /// registered already, or one its server refuses.
    pub fn on_notifying<Req, Res, Not>(
        &self,
        descriptor: &NotifyingDescriptor<Req, Res, Not>,
        callback: ResolverCallback<Req, Res>,
    ) -> Result<(), ProgrammerError>
    where
        Req: PayloadCodec + Clone,
        Res: PayloadCodec + Clone,
        Not: PayloadCodec + Clone,
        Req::Value: Clone + fmt::Debug + Sync,
        Res::Value: Clone + fmt::Debug + Sync,
        Not::Value: Clone + fmt::Debug + Sync,
    {
        let procedure = descriptor.descriptor.procedure().clone();
        let identity: Made = Arc::<DescriptorInit<Req, Res>>::clone(&descriptor.descriptor.init);
        let descriptor = descriptor.clone();
        let binder: Binder = Box::new(move |server: &Server, bound: &Bound| {
            let (dependencies, listed) = dependencies_of(&descriptor.descriptor, bound)?;
            let resolver: NotificationResolverOf<Req, Res, Not> =
                server.services().get_notification_resolver(
                    descriptor.descriptor.procedure(),
                    NotificationResolverDependencies::new(
                        dependencies,
                        (*descriptor.notification).clone(),
                    ),
                )?;
            let (registration, notifier) = resolver.registration((callback, Some(listed)));
            let made: Made = Arc::new(notifier);

            Ok((registration, Some(made)))
        });

        self.add((&procedure, ProcedureKind::Notifies, &identity), binder)
    }

    /// Offers the service on `server`, whole or not at all: its commands made and its resolvers
    /// registered at once, one given meanwhile among them.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a service offered already, or a command or a resolver its server
    /// refuses: nothing of the service is then registered, and it is offered no more.
    pub fn offer(&self, server: &Server) -> Result<(), ProgrammerError> {
        let (procedures, bound, validates) = {
            let mut inner = locked(&self.inner);

            if !matches!(inner.offer, Offer::Awaited) {
                return Err(ProgrammerError::new(
                    "a service is offered on one server, once",
                ));
            }

            inner.offer = Offer::Underway;

            (
                inner.procedures.clone(),
                inner.bound.clone(),
                inner.validates,
            )
        };
        let _unwinding = Unwinding(self);
        let mut offering = Offering::default();

        offering.make_commands(server, (&procedures, (validates, bound.fail_fast)));

        // ! made with this service's lock let go of, an application's codec being cloned, so more may
        // be given meanwhile: registered once none is left to make
        let offered = loop {
            let mut inner = locked(&self.inner);
            let given = inner.given();

            if given.is_empty() {
                break inner.register(server, &mut offering);
            }

            drop(inner);
            offering.make_resolvers(server, (given, &bound));
        };

        drop(self.unneeded_hooks());

        offered
    }

    // ! the hooks no procedure left without a resolver names, taken out, since the resolvers they
    // admit hold them: the caller drops them with this service's lock let go of, a drop being the
    // application's code
    fn unneeded_hooks(&self) -> BTreeMap<&'static str, AdmissionHook> {
        let mut inner = locked(&self.inner);
        let is_refused = matches!(inner.offer, Offer::Refused);
        let needed: Vec<&'static str> = inner
            .procedures
            .iter()
            .filter(|described| {
                !is_refused
                    && !inner
                        .binders
                        .iter()
                        .any(|(held, _)| *held == described.procedure.address())
            })
            .flat_map(|described| described.admission.hooks())
            .collect();

        inner
            .bound
            .hooks
            .extract_if(.., |name, _| !needed.contains(name))
            .collect()
    }

    // the lookup of what is made of `descriptor`'s procedure, a procedure of `kind` this service
    // holds as that same descriptor, refused otherwise, as the other sides' handles are
    fn looking<Req: PayloadCodec, Res: PayloadCodec>(
        &self,
        descriptor: &Descriptor<Req, Res>,
        kind: ProcedureKind,
    ) -> Result<Looking, ProgrammerError> {
        let identity: Made = Arc::<DescriptorInit<Req, Res>>::clone(&descriptor.init);
        let name = &descriptor.procedure().procedure_name;
        let held = locked(&self.inner)
            .procedures
            .iter()
            .find(|known| Arc::ptr_eq(&known.descriptor, &identity))
            .map(|known| known.procedure.procedure_kind);

        match held {
            None => Err(ProgrammerError::new(format!(
                "{name} is no procedure of this service"
            ))),
            Some(held) if held != Some(kind) => Err(ProgrammerError::new(format!(
                "{name} is no {} of this service",
                if kind == ProcedureKind::Command {
                    "command"
                } else {
                    "procedure that notifies"
                }
            ))),
            Some(_) => Ok(Looking {
                inner: Arc::clone(&self.inner),
                address: descriptor.procedure().address(),
                is_command: kind == ProcedureKind::Command,
            }),
        }
    }

    /// The requester of the command `descriptor` describes, given before the service is offered:
    /// its calls go once the service is offered, and one made before is refused.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a descriptor other than the one this service was built with, or
    /// one of no command.
    pub fn command_of<Req, Res>(
        &self,
        descriptor: &Descriptor<Req, Res>,
    ) -> Result<CommandRequester<Req, Res>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
    {
        let looking = self.looking(descriptor, ProcedureKind::Command)?;

        Ok(
            Lookup::<CommandRequester<Req, Res>>::current(&looking).unwrap_or_else(|| {
                CommandRequester::looked(descriptor.procedure().clone(), Arc::new(looking))
            }),
        )
    }

    /// The notifier of the procedure `descriptor` describes, given before the service is offered:
    /// it sends to nobody, and resolves, until the service is offered and its resolver registered.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a descriptor other than the one this service was built with.
    pub fn notifier_of<Req, Res, Not>(
        &self,
        descriptor: &NotifyingDescriptor<Req, Res, Not>,
    ) -> Result<Notifier<Not>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
        Not: PayloadCodec,
    {
        let looking = self.looking(&descriptor.descriptor, ProcedureKind::Notifies)?;

        Ok(
            Lookup::<Notifier<Not>>::current(&looking).unwrap_or_else(|| {
                Notifier::looked(descriptor.descriptor.procedure().clone(), Arc::new(looking))
            }),
        )
    }

    /// The procedures that answer, and hold no resolver yet.
    #[must_use]
    pub fn procedures_without_resolver(&self) -> Vec<Procedure> {
        let inner = locked(&self.inner);

        inner
            .procedures
            .iter()
            .filter(|described| {
                described.procedure.procedure_kind != Some(ProcedureKind::Command)
                    && !inner
                        .binders
                        .iter()
                        .any(|(held, _)| *held == described.procedure.address())
            })
            .map(|described| described.procedure.clone())
            .collect()
    }
}

// ── What a service sends ─────────────────────────────────────────────────────────────────────

/// What a service sends one connection: its commands and its notifications.
#[derive(Debug, Clone)]
pub struct ServiceConnection<Commands, Notifiers> {
    command: Commands,
    notify: Notifiers,
}

impl<Commands, Notifiers> ServiceConnection<Commands, Notifiers> {
    /// The service's commands and its notifiers, each to that connection already.
    #[must_use]
    pub const fn new(command: Commands, notify: Notifiers) -> Self {
        Self { command, notify }
    }

    /// The service's commands, each to that connection.
    #[must_use]
    pub const fn command(&self) -> &Commands {
        &self.command
    }

    /// Notifies each procedure's subscriptions on that connection.
    #[must_use]
    pub const fn notify(&self) -> &Notifiers {
        &self.notify
    }
}

/// What a service sends several connections: its notifications, since a command waits for the
/// answer of one.
#[derive(Debug, Clone)]
pub struct ServiceConnections<Notifiers> {
    notify: Notifiers,
}

impl<Notifiers> ServiceConnections<Notifiers> {
    /// The service's notifiers, each to those connections already.
    #[must_use]
    pub const fn new(notify: Notifiers) -> Self {
        Self { notify }
    }

    /// Notifies each procedure's subscriptions on those connections.
    #[must_use]
    pub const fn notify(&self) -> &Notifiers {
        &self.notify
    }
}

// ── The client side of one service ───────────────────────────────────────────────────────────

/// What a client side of a service is given besides its client, every member optional: the windows
/// of its procedures that notify, and whether it validates.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct ServiceClientOptions {
    /// Whether the judging of a request by its procedure's rules stops at its first violation,
    /// protovalidate's `failFast` (spec 18.5): a requester's, and a command's before its resolver;
    /// `false` when none.
    pub fail_fast: Option<bool>,
    /// Whether each requester judges a request's value by its procedure's rules before it is
    /// written, a subscribing request among them, so that a call they refuse fails before it goes,
    /// with `PAYLOAD_INVALID` (spec 18.2): `false` when none.
    pub validates: Option<bool>,
    /// The window of each procedure that notifies, by its name, above 0: its subscription paced at
    /// it (spec 11.4). One not given goes unpaced; a window for a name that is no procedure of the
    /// service that notifies is refused as the client side is built.
    pub windows: Option<BTreeMap<String, u64>>,
}

// a procedure of the service, with what its client side made of it: none for a command
struct Held {
    described: ServiceProcedure,
    made: Option<ClientMade>,
}

struct ClientInner {
    services: ServiceManagerClient,
    fail_fast: bool,
    procedures: Vec<Held>,
    // the commands given their resolver, by address
    answered: Mutex<BTreeSet<ProcedureAddress>>,
}

/// The client side of one service, over one client.
///
/// A requester of each procedure its server answers and a notification of each that notifies, each
/// made once, as it is built, at the window its options give; and the resolver of each command it
/// answers, by [`ServiceClient::on`].
#[derive(Clone)]
pub struct ServiceClient {
    inner: Arc<ClientInner>,
}

impl fmt::Debug for ServiceClient {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ServiceClient")
            .finish_non_exhaustive()
    }
}

impl ServiceClient {
    /// The client side of the service of `procedures`, over `client`: each requester and each
    /// notification made now, declared to its router.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for two procedures at one address, of two service ids or of one name
    /// (spec 16.6); then for a window given for a name that is no procedure of the service that
    /// notifies; then for a window of 0, or a procedure its client's services hold already at another
    /// window, a second client side over one client; then for a procedure its router refuses to
    /// declare.
    pub fn new<T: ClientTransport + ?Sized>(
        procedures: Vec<ServiceProcedure>,
        client: &Client<T>,
        options: &ServiceClientOptions,
    ) -> Result<Self, ProgrammerError> {
        check_procedures(&procedures)?;

        let windows = options.windows.clone().unwrap_or_default();

        if let Some(name) = windows.keys().find(|name| {
            !procedures.iter().any(|described| {
                described.procedure.procedure_kind == Some(ProcedureKind::Notifies)
                    && described.procedure.procedure_name == **name
            })
        }) {
            return Err(ProgrammerError::new(format!(
                "a window is given for {name}, which is no procedure of this service that notifies"
            )));
        }

        let services = client.services().clone();
        let fail_fast = options.fail_fast.unwrap_or(false);
        let validates = options.validates.unwrap_or(false);
        let mut held = Vec::with_capacity(procedures.len());

        // * each requester and notification made once, as the client side is built (decision 0013)
        for described in procedures {
            let made = match &described.client {
                Some(make) => Some(make(
                    &services,
                    Making {
                        validates,
                        fail_fast,
                        window: windows.get(&described.procedure.procedure_name).copied(),
                    },
                )?),
                None => None,
            };

            held.push(Held { described, made });
        }

        Ok(Self {
            inner: Arc::new(ClientInner {
                services,
                fail_fast,
                procedures: held,
                answered: Mutex::new(BTreeSet::new()),
            }),
        })
    }

    // what the client side holds of `descriptor`'s procedure, the same descriptor, refused otherwise
    fn held<Req: PayloadCodec, Res: PayloadCodec>(
        &self,
        descriptor: &Descriptor<Req, Res>,
    ) -> Result<&Held, ProgrammerError> {
        let identity: Made = Arc::<DescriptorInit<Req, Res>>::clone(&descriptor.init);

        self.inner
            .procedures
            .iter()
            .find(|held| Arc::ptr_eq(&held.described.descriptor, &identity))
            .ok_or_else(|| {
                ProgrammerError::new(format!(
                    "{} is no procedure of this service",
                    descriptor.procedure().procedure_name
                ))
            })
    }

    /// The requester of the procedure `descriptor` describes, made as the client side was built:
    /// one of a procedure that notifies, by its [`NotifyingDescriptor::descriptor`], opens no
    /// subscription (spec 11.2), which its notification's registrations do.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a descriptor other than the one this client side was built with,
    /// or one of a command, which its server calls.
    pub fn requester_of<Req, Res>(
        &self,
        descriptor: &Descriptor<Req, Res>,
    ) -> Result<Request<Req, Res>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
    {
        self.held(descriptor)?
            .made
            .as_ref()
            .and_then(|made| made.requester.downcast_ref::<Request<Req, Res>>())
            .cloned()
            .ok_or_else(|| {
                ProgrammerError::new(format!(
                    "{} is no procedure this service's server answers",
                    descriptor.procedure().procedure_name
                ))
            })
    }

    /// The notification of the procedure `descriptor` describes, at the window the options gave
    /// it, or none.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a descriptor other than the one this client side was built with.
    pub fn notification_of<Req, Res, Not>(
        &self,
        descriptor: &NotifyingDescriptor<Req, Res, Not>,
    ) -> Result<Notification<Req, Res, Not>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
        Not: PayloadCodec,
    {
        self.held(&descriptor.descriptor)?
            .made
            .as_ref()
            .and_then(|made| made.notification.as_ref())
            .and_then(|made| made.downcast_ref::<Notification<Req, Res, Not>>())
            .cloned()
            .ok_or_else(|| {
                ProgrammerError::new(format!(
                    "{} is no procedure of this service that notifies",
                    descriptor.descriptor.procedure().procedure_name
                ))
            })
    }

    /// Registers `callback` as the resolver of the command `descriptor` describes, its admission
    /// its rule's: a call in no session refused `SESSION_REQUIRED` for a session's; and its request
    /// judged by its rules before it, always.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a descriptor of no command this client side was built with, a
    /// command admitted by a hook, which a client side is given none of, one given its resolver
    /// already, or one its router refuses.
    pub fn on<Req, Res>(
        &self,
        descriptor: &Descriptor<Req, Res>,
        callback: ResolverCallback<Req, Res>,
    ) -> Result<(), ProgrammerError>
    where
        Req: PayloadCodec + Clone,
        Res: PayloadCodec + Clone,
        Req::Value: Clone + fmt::Debug + Sync,
        Res::Value: Clone + fmt::Debug + Sync,
    {
        let init = &descriptor.init;
        let name = &init.procedure.procedure_name;
        let address = init.procedure.address();

        if !self.held(descriptor).is_ok_and(|held| {
            held.described.procedure.procedure_kind == Some(ProcedureKind::Command)
        }) {
            return Err(ProgrammerError::new(format!(
                "{name} is no command this service's client answers"
            )));
        }

        if let Some(hook) = init.admission.hooks().next() {
            return Err(ProgrammerError::new(format!(
                "{name} is admitted by the hook {hook}, which a client side is given none of"
            )));
        }

        if !locked_answered(&self.inner.answered).insert(address) {
            return Err(ProgrammerError::new(format!(
                "{name} is already a registered resolver"
            )));
        }

        // * a client's router resolves a command's credential to a session as a server does, so a
        // session's rule is the same on both ends of a call, its refusal the client's
        let before_request = (init.admission == AdmissionRule::Session).then(|| {
            BeforeRequest::new(
                |request: &AdmissionRequest| request.session.is_some(),
                Some(
                    Failure::protocol(ProtocolCode::SESSION_REQUIRED, RouterSide::Client)
                        .saying(CALL_IN_NO_SESSION),
                ),
            )
        });
        let registered = self
            .inner
            .services
            .get_command_resolver(
                &init.procedure,
                RequestResolverDependencies {
                    request: init.request.clone(),
                    result: init.result.clone(),
                    before_request,
                    // * a command is judged as a server's request is, before its resolver, always
                    validate: init.validate.clone(),
                    fail_fast: self.inner.fail_fast,
                },
            )
            .and_then(|resolver| {
                resolver.register(
                    (
                        callback,
                        Some(init.failures.iter().map(ListedFailure::code).collect()),
                    ),
                    false,
                )
            });

        if registered.is_err() {
            locked_answered(&self.inner.answered).remove(&address);
        }

        registered
    }
}

fn locked_answered(
    answered: &Mutex<BTreeSet<ProcedureAddress>>,
) -> MutexGuard<'_, BTreeSet<ProcedureAddress>> {
    answered.lock().unwrap_or_else(PoisonError::into_inner)
}
