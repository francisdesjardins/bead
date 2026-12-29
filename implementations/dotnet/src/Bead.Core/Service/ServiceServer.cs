using System.Diagnostics;
using System.Globalization;

namespace Bead;

/// <summary>
/// How a resolver of the service layer answers its request, once: a result, a failure its procedure
/// lists, or a refusal of admission.
/// </summary>
/// <typeparam name="TResult">What a result carries.</typeparam>
/// <typeparam name="TFailure">The failures its procedure lists.</typeparam>
public interface IServiceResponse<TResult, TFailure>
    where TFailure : IApplicationFailure
{
    /// <summary>Answers with <paramref name="result"/>.</summary>
    Task Answer(TResult result);

    /// <summary>Answers with a failure its procedure lists, and why.</summary>
    Task Fail(TFailure failure, string detail = "");

    /// <summary>Answers with a refusal of admission.</summary>
    Task Fail(AdmissionFailure refusal);
}

/// <summary>As <see cref="IServiceResponse{TResult, TFailure}"/>, for a procedure that notifies: it may subscribe first.</summary>
/// <typeparam name="TResult">What a result carries.</typeparam>
/// <typeparam name="TFailure">The failures its procedure lists.</typeparam>
public interface IServiceNotificationResponse<TResult, TFailure> : IServiceResponse<TResult, TFailure>
    where TFailure : IApplicationFailure
{
    /// <summary>Subscribes the requester now, as <see cref="INotificationResponse{TPayload}.RegisterNotification"/> does.</summary>
    Task<uint> RegisterNotification();
}

/// <summary>What answers the calls of a procedure of the service layer, decoded.</summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResult">What a result carries.</typeparam>
/// <typeparam name="TFailure">The failures its procedure lists.</typeparam>
public delegate Task ServiceResolverCallback<TRequest, TResult, TFailure>(RequestProps<TRequest> request, IServiceResponse<TResult, TFailure> response)
    where TFailure : IApplicationFailure;

/// <summary>What answers the calls of a procedure of the service layer that notifies, decoded; it may subscribe first.</summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResult">What a result carries.</typeparam>
/// <typeparam name="TFailure">The failures its procedure lists.</typeparam>
public delegate Task ServiceNotificationResolverCallback<TRequest, TResult, TFailure>(RequestProps<TRequest> request, IServiceNotificationResponse<TResult, TFailure> response)
    where TFailure : IApplicationFailure;

/// <summary>
/// What notifies the subscribers of one procedure that notifies, as its options, when any, filter
/// them: a server side's handle of that procedure, given before its service is offered.
/// </summary>
/// <typeparam name="TNotification">What a notification carries.</typeparam>
public delegate Task Notifier<TNotification>(TNotification notification, NotifyOptions? options = null);

/// <summary>
/// The hooks a server side of <typeparamref name="TService"/> is given, as the service layer reads
/// them: each by the name its procedures give it. A service's record of hooks, which beadc generates
/// with a required member a hook, implements it.
/// </summary>
/// <typeparam name="TService">The service's type tag: the hooks of another service are another type.</typeparam>
public interface IServiceAdmissions<TService>
{
    /// <summary>Each hook, by the name its procedures give it, in a dictionary of its own.</summary>
    IReadOnlyDictionary<string, AdmissionHook> ToDictionary();
}

/// <summary>What a server side of <typeparamref name="TService"/> is given: its hooks.</summary>
/// <typeparam name="TService">The service's type tag.</typeparam>
public sealed record ServiceServerOptions<TService>
{
    /// <summary>
    /// The hooks its procedures name, none where they name none: required exactly when a procedure
    /// names a hook (0047), so that their absence then, a hook a procedure names that they lack, one
    /// they give that no procedure names, and one that is null, are an
    /// <see cref="ArgumentException"/> as the service is built.
    /// </summary>
    public IServiceAdmissions<TService>? Admissions { get; init; }

    /// <summary>
    /// Whether the judging of a request by its procedure's rules stops at its first violation,
    /// protovalidate's <c>failFast</c> (spec 18.5), its detail saying it stopped; every rule is
    /// judged by default.
    /// </summary>
    public bool FailFast { get; init; }

    /// <summary>
    /// Whether each command's requester judges its request's value by its procedure's rules before
    /// it is written, so that a call they refuse fails before it goes, with PAYLOAD_INVALID; none
    /// does by default, as a client side's options say.
    /// </summary>
    public bool Validates { get; init; }
}

/// <summary>
/// The server side of the service whose type tag is <typeparamref name="TService"/>, offered on one
/// Bead server: a resolver of each request registered by <c>On</c>, before or after
/// <see cref="Offer"/>; each command to a connection it names, and a notifier of each procedure that
/// notifies. Each resolver and requester is declared once, its admission made of its rule as the
/// service is offered.
/// </summary>
/// <typeparam name="TService">The service's type tag.</typeparam>
public sealed class ServiceServer<TService>
{
    private readonly Lock _gate = new();
    private readonly Dictionary<ProcedureAddress, IServiceProcedure<TService>> _procedures;
    private readonly IReadOnlyDictionary<string, AdmissionHook> _hooks;
    private readonly RequesterJudging _judging;

    // what registers each resolver given, kept until the service is offered, and run at once after
    private readonly Dictionary<ProcedureAddress, Action<OfferedOn>> _resolvers = [];

    // those its offer is still to register, while it is under way: a resolver given meanwhile joins
    // them
    private readonly Queue<Action<OfferedOn>> _joining = [];

    // what the service holds once offered: what it registers by, each hook's admission, each
    // command's requester, and the resolver of each procedure that notifies
    private readonly Dictionary<string, BeforeRequest> _admissions = new(StringComparer.Ordinal);
    private readonly Dictionary<ProcedureAddress, object> _commands = [];
    private readonly Dictionary<ProcedureAddress, object> _notifiers = [];
    private Offering _offering = Offering.Awaited;
    private OfferedOn? _offeredOn;

    /// <summary>
    /// The server side of <paramref name="procedures"/>: two at one address, of two service ids or
    /// of one name (spec 16.6), one the service layer did not describe, a hook a procedure names that
    /// the options lack, one they give that no procedure names, and one that is no hook, are an
    /// <see cref="ArgumentException"/>.
    /// </summary>
    public ServiceServer(IReadOnlyList<IServiceProcedure<TService>> procedures, ServiceServerOptions<TService> options)
        : this(procedures, (HooksOf(options), new RequesterJudging { FailFast = options.FailFast, Validates = options.Validates }))
    {
    }

    /// <summary>
    /// The server side of <paramref name="procedures"/>, given no options: as the constructor that
    /// takes them, for procedures that name no hook.
    /// </summary>
    public ServiceServer(IReadOnlyList<IServiceProcedure<TService>> procedures)
        : this(procedures, (new Dictionary<string, AdmissionHook>(), RequesterJudging.None))
    {
    }

    private ServiceServer(
        IReadOnlyList<IServiceProcedure<TService>> procedures,
        (IReadOnlyDictionary<string, AdmissionHook> Hooks, RequesterJudging Judging) made)
    {
        ArgumentNullException.ThrowIfNull(procedures);

        _hooks = made.Hooks;
        _judging = made.Judging;

        _procedures = ServiceLayer.HeldOf(procedures);

        ServiceLayer.CheckHooks(_procedures.Values, _hooks);
    }

    // the hooks the options give, by name, read once
    private static IReadOnlyDictionary<string, AdmissionHook> HooksOf(ServiceServerOptions<TService> options)
    {
        ArgumentNullException.ThrowIfNull(options);

        // none given gives no hook, as the TypeScript side reads admissions undefined: a procedure that
        // names one is refused by the check that follows
        return options.Admissions?.ToDictionary() ?? new Dictionary<string, AdmissionHook>();
    }

    /// <summary>
    /// Registers the resolver of a request, before or after <see cref="Offer"/>: a procedure the
    /// service lacks, or one given its resolver already, is an <see cref="ArgumentException"/>, and
    /// one given to a service whose offer was refused, an <see cref="InvalidOperationException"/>.
    /// </summary>
    public void On<TRequest, TResult, TFailure>(
        RequestProcedure<TService, TRequest, TResult, TFailure> procedure,
        ServiceResolverCallback<TRequest, TResult, TFailure> callback)
        where TFailure : IApplicationFailure
    {
        ArgumentNullException.ThrowIfNull(procedure);
        ArgumentNullException.ThrowIfNull(callback);

        var bindings = procedure.Bindings;

        Register(procedure, (on) =>
        {
            on.Manager.GetRequestResolver(
                procedure.Procedure,
                new RequestResolverDependencies<TRequest, TResult>
                {
                    BeforeRequest = AdmissionOf((procedure.Admission, on)),
                    FailFast = _judging.FailFast,
                    Serializer = new ServerCodecs<TRequest, TResult>(bindings.Request, bindings.Result),

                    // * its rules judged by its service manager, after its decode and before its resolver
                    Validate = bindings.Validate,
                })((request, response) =>
                {
                    return callback(request, new ServiceResponse<TResult, TFailure>(response));
                });
        });
    }

    /// <summary>
    /// Registers the resolver of a procedure that notifies, before or after <see cref="Offer"/>, as
    /// the other <c>On</c> does.
    /// </summary>
    public void On<TRequest, TResult, TNotification, TFailure>(
        RequestProcedure<TService, TRequest, TResult, TNotification, TFailure> procedure,
        ServiceNotificationResolverCallback<TRequest, TResult, TFailure> callback)
        where TFailure : IApplicationFailure
    {
        ArgumentNullException.ThrowIfNull(procedure);
        ArgumentNullException.ThrowIfNull(callback);

        var bindings = procedure.Bindings;
        var address = procedure.Procedure.Address;

        Register(procedure, (on) =>
        {
            INotificationResolver<TNotification>? resolver = null;

            resolver = on.Manager.NotificationResolverOf(
                procedure.Procedure,
                new NotificationResolverDependencies<TRequest, TResult, TNotification>
                {
                    BeforeRequest = AdmissionOf((procedure.Admission, on)),
                    FailFast = _judging.FailFast,
                    Serializer = new ServerNotificationCodecs<TRequest, TResult, TNotification>(bindings),
                    Validate = bindings.Validate,
                })((request, response) =>
                {
                    // ! a router written by hand may hand it a call before its registration returns, and
                    // that call may notify
                    HoldNotifier(address, resolver);

                    return callback(request, new ServiceNotificationResponse<TResult, TFailure>(response));
                });

            on.Manager.Register(resolver);
            HoldNotifier(address, resolver);
        });
    }

    /// <summary>
    /// Offers the service on <paramref name="server"/>: each hook's admission made, each command's
    /// requester made, and every resolver registered, now and as each is given. One its server
    /// refuses, for one procedure, registers none of them there and declares none to its registry; its
    /// service is then offered nowhere, and takes no other resolver. A router an application wrote takes
    /// them one at a time, and keeps those before the one it refuses. A server that gives no
    /// <see cref="IBeadServer.RequireSession"/> is refused a service one of whose procedures asks for a
    /// session. A second offer is an <see cref="InvalidOperationException"/>.
    /// </summary>
    public void Offer(IBeadServer server)
    {
        ArgumentNullException.ThrowIfNull(server);

        lock (_gate)
        {
            if (_offering != Offering.Awaited)
            {
                throw new InvalidOperationException("a service is offered on one server, once");
            }

            _offering = Offering.Underway;

            foreach (var register in _resolvers.Values)
            {
                _joining.Enqueue(register);
            }
        }

        OfferedOn on;

        try
        {
            // ! read with no lock held: a server an application wrote runs its code here, which may
            // give a resolver, offer another service, or wait on a thread that does either
            on = new OfferedOn(server.Services.Manager, AsksForSession() ? SessionOf(server) : null);
        }
        catch
        {
            Spend();

            throw;
        }

        if (on.Manager.OwnRouter is { } router)
        {
            // ! held to the end, its refusal's too: a resolver another thread gives meanwhile is
            // registered by the offer or after it, or refused, never passed over
            lock (_gate)
            {
                router.Together(() =>
                {
                    RegisterAll(on);
                });
            }
        }
        else
        {
            // ! with no lock held: a router written by hand is the application's code
            RegisterAll(on);
        }
    }

    // whether a procedure it answers asks for a session: its server is not asked for that admission
    // otherwise, since one an application wrote may have none to give
    private bool AsksForSession()
    {
        return _procedures.Values.Where((procedure) =>
        {
            return !ServiceLayer.IsCommand(procedure);
        }).Any((procedure) =>
        {
            return procedure.Admission.Kind == AdmissionKind.Session || procedure.Admission.Rules.Any((listed) =>
            {
                return listed.HookName is null;
            });
        });
    }

    // ! refused here: a server an application wrote may give none, and a rule left without its
    // admission admits every call
    private static BeforeRequest SessionOf(IBeadServer server)
    {
        return server.RequireSession ?? throw new ArgumentException(
            "the server gives no admission of a session, which a procedure of the service asks for",
            nameof(server));
    }

    // the service of an offer refused: it keeps nothing it made, and is offered no more
    private void Spend()
    {
        lock (_gate)
        {
            _offering = Offering.Refused;
            _joining.Clear();
            _admissions.Clear();
            _commands.Clear();
            _notifiers.Clear();
        }
    }

    // makes what the service holds once offered, and registers every resolver given, those given
    // meanwhile among them; one refused spends the service
    private void RegisterAll(OfferedOn on)
    {
        try
        {
            // * each hook's admission built once, its refusal the router's own ACCESS_DENIED
            foreach (var (name, hook) in _hooks)
            {
                _admissions[name] = new BeforeRequest(hook.Admits, Failure.OfProtocol(ProtocolCode.AccessDenied, hook.Detail)) { Hook = name };
            }

            foreach (var procedure in _procedures.Values.Where(ServiceLayer.IsCommand))
            {
                var requester = ((IDescribedProcedure)procedure).RequesterOn(on.Manager, _judging);

                lock (_gate)
                {
                    _commands[procedure.Procedure.Address] = requester;
                }
            }

            while (NextToRegister(on) is { } register)
            {
                register(on);
            }
        }
        catch
        {
            Spend();

            throw;
        }
    }

    // the next resolver the offer registers; none once every one is, the service offered from then on
    private Action<OfferedOn>? NextToRegister(OfferedOn on)
    {
        lock (_gate)
        {
            if (_joining.TryDequeue(out var register))
            {
                return register;
            }

            _offering = Offering.Offered;
            _offeredOn = on;

            return null;
        }
    }

    // holds a procedure's notifier once its resolver is registered, or from its first call, which a
    // router written by hand may make sooner. ! no earlier, and none once its router refused it: the
    // subscribers it would notify may be those of the resolver that has its address
    private void HoldNotifier(ProcedureAddress address, object? resolver)
    {
        lock (_gate)
        {
            if (resolver is not null && _offering != Offering.Refused && _resolvers.ContainsKey(address))
            {
                _notifiers[address] = resolver;
            }
        }
    }

    /// <summary>
    /// A command to the connection <paramref name="connectionHandle"/> names. One called before the
    /// service is offered is an <see cref="InvalidOperationException"/>, thrown at the call; a command
    /// the service lacks, an <see cref="ArgumentException"/>.
    /// </summary>
    public Command<TRequest, TResult> CommandOf<TRequest, TResult, TFailure>(CommandProcedure<TService, TRequest, TResult, TFailure> procedure, string connectionHandle)
        where TFailure : IApplicationFailure
    {
        ArgumentNullException.ThrowIfNull(procedure);
        ArgumentNullException.ThrowIfNull(connectionHandle);
        ServiceLayer.CheckKnown(_procedures, procedure);

        var address = procedure.Procedure.Address;

        return (request, options) =>
        {
            object? made;

            lock (_gate)
            {
                _commands.TryGetValue(address, out made);
            }

            if (made is not CommandRequester<TRequest, TResult> requester)
            {
                throw new InvalidOperationException(
                    $"{procedure.Procedure.ProcedureName} is a command of a service not offered yet: its requester is made as the service is offered");
            }

            return requester.To(connectionHandle)(request, options);
        };
    }

    /// <summary>
    /// What notifies the subscribers of a procedure that notifies on the connections of
    /// <paramref name="recipients"/>, every one when none is given, as its options filter them: before
    /// the service is offered, or before its resolver is registered, it sends nothing and resolves. A
    /// procedure the service lacks is an <see cref="ArgumentException"/>.
    /// </summary>
    public Notifier<TNotification> NotifierOf<TRequest, TResult, TNotification, TFailure>(
        RequestProcedure<TService, TRequest, TResult, TNotification, TFailure> procedure, Recipients? recipients = null)
        where TFailure : IApplicationFailure
    {
        ArgumentNullException.ThrowIfNull(procedure);
        ServiceLayer.CheckKnown(_procedures, procedure);

        var address = procedure.Procedure.Address;

        return (notification, options) =>
        {
            object? resolver;

            lock (_gate)
            {
                _notifiers.TryGetValue(address, out resolver);
            }

            return resolver is IRecipientsNotifier<TNotification> notifier
                ? notifier.NotifierTo(recipients ?? Recipients.Every)(notification, options)
                : Task.CompletedTask;
        };
    }

    /// <summary>The procedures a client calls that no <c>On</c> answers: the router answers them PROCEDURE_UNKNOWN.</summary>
    public IReadOnlyList<Procedure> ProceduresWithoutResolver()
    {
        lock (_gate)
        {
            return [.. _procedures.Values.Where((procedure) =>
            {
                return !ServiceLayer.IsCommand(procedure) && !_resolvers.ContainsKey(procedure.Procedure.Address);
            }).Select((procedure) =>
            {
                return procedure.Procedure;
            })];
        }
    }

    // a resolver given: kept, and registered at once once the service is offered; one given to a
    // service whose offer was refused, and a second for its procedure, refused
    private void Register(IServiceProcedure<TService> procedure, Action<OfferedOn> register)
    {
        ServiceLayer.CheckKnown(_procedures, procedure);

        var address = procedure.Procedure.Address;
        OfferedOn? on;

        lock (_gate)
        {
            if (_offering == Offering.Refused)
            {
                throw new InvalidOperationException($"{procedure.Procedure.ProcedureName} is given to a service whose offer was refused");
            }

            if (_resolvers.ContainsKey(address))
            {
                throw new ArgumentException($"{procedure.Procedure.ProcedureName} is already a registered resolver", nameof(procedure));
            }

            on = _offeredOn;
            _resolvers[address] = register;

            if (_offering == Offering.Underway)
            {
                _joining.Enqueue(register);
            }

            if (on?.Manager.OwnRouter is not null)
            {
                RegisterAlone(address, (register, on));

                return;
            }
        }

        if (on is not null)
        {
            // ! with no lock held: a router written by hand is the application's code
            RegisterAlone(address, (register, on));
        }
    }

    // registers a resolver given after the offer: one its router refuses is kept by neither, nor its
    // notifier, held already where that router called it first
    private void RegisterAlone(ProcedureAddress address, (Action<OfferedOn> Register, OfferedOn On) given)
    {
        try
        {
            given.Register(given.On);
        }
        catch
        {
            lock (_gate)
            {
                _resolvers.Remove(address);
                _notifiers.Remove(address);
            }

            throw;
        }
    }

    // what a service registers by, read of its server once, as it is offered: no admission of a
    // session where none of its procedures asks for one
    private sealed record OfferedOn(ServiceManager Manager, BeforeRequest? RequireSession);

    // where a service's one offer is: awaited, under way, taken whole by its server, or refused
    private enum Offering
    {
        Awaited,
        Underway,
        Offered,
        Refused,
    }

    // the admission of a rule on the server it is offered on: none for every call, the server's own
    // for a session, and the hook's, made once, for a hook
    private BeforeRequest? AdmissionOf((AdmissionRule Rule, OfferedOn On) admitting)
    {
        var (rule, on) = admitting;

        return rule.Kind switch
        {
            AdmissionKind.None => null,
            AdmissionKind.Session => on.RequireSession ?? throw new UnreachableException(),
            AdmissionKind.Hook => _admissions[rule.HookName ?? throw new UnreachableException()],
            AdmissionKind.AllOf => BeforeRequest.InOrder([.. rule.Rules.Select((listed) =>
            {
                return listed.HookName is { } name ? _admissions[name] : on.RequireSession ?? throw new UnreachableException();
            })]),
            _ => throw new UnreachableException(),
        };
    }
}

/// <summary>What a service's server sends to one connection: its commands and its notifications.</summary>
/// <typeparam name="TCommands">The service's commands, by their names.</typeparam>
/// <typeparam name="TNotifiers">The service's notifiers, by their names.</typeparam>
public sealed class ServiceConnection<TCommands, TNotifiers>
{
    /// <summary>Each command, to that connection.</summary>
    public required TCommands Command { get; init; }

    /// <summary>Notifies each procedure's subscribers on that connection.</summary>
    public required TNotifiers Notify { get; init; }
}

/// <summary>What a service's server sends to several connections: its notifications.</summary>
/// <typeparam name="TNotifiers">The service's notifiers, by their names.</typeparam>
public sealed class ServiceConnections<TNotifiers>
{
    /// <summary>Notifies each procedure's subscribers on those connections.</summary>
    public required TNotifiers Notify { get; init; }
}

/// <summary>What the server side and the client side of a service check alike.</summary>
internal static class ServiceLayer
{
    /// <summary>
    /// A service's descriptors by their addresses: one the service layer did not describe, a second at one
    /// address, whatever its name and its kind, one of another service id than those held, and one of
    /// a name another holds (spec 16.6, 16.7), are an <see cref="ArgumentException"/>.
    /// </summary>
    public static Dictionary<ProcedureAddress, IServiceProcedure<TService>> HeldOf<TService>(IEnumerable<IServiceProcedure<TService>> procedures)
    {
        var held = new Dictionary<ProcedureAddress, IServiceProcedure<TService>>();
        var names = new Dictionary<string, Procedure>(Identity.OneName);
        Procedure? first = null;

        foreach (var procedure in procedures)
        {
            CheckDescribed(procedure);

            var given = procedure.Procedure;
            var address = given.Address;

            if (!held.TryAdd(address, procedure))
            {
                throw new ArgumentException(
                    string.Create(
                        CultureInfo.InvariantCulture,
                        $"{given.ProcedureName} is at {address.ServiceId}/{address.ProcedureId}, where the service holds {held[address].Procedure.ProcedureName} already"),
                    nameof(procedures));
            }

            first ??= given;

            // * those held are all of the first's service id
            var other = first.ServiceId == given.ServiceId ? names.GetValueOrDefault(given.ProcedureName) : first;

            if (other is null)
            {
                names.Add(given.ProcedureName, given);

                continue;
            }

            // ! an identity at fault is told by its own reason (spec 16.10): service 0 is no second service
            foreach (var declared in held.Values)
            {
                Identity.Check(declared.Procedure, nameof(procedures));
            }

            var rule = other.ServiceId == given.ServiceId ? "a name has one address" : "a service has one id";

            throw new ArgumentException(
                string.Create(
                    CultureInfo.InvariantCulture,
                    $"{given.ProcedureName} is at {address.ServiceId}/{address.ProcedureId}, where the service holds {other.ProcedureName} at {other.ServiceId}/{other.ProcedureId}: {rule}"),
                nameof(procedures));
        }

        return held;
    }

    private static void CheckDescribed<TService>(IServiceProcedure<TService> procedure)
    {
        ArgumentNullException.ThrowIfNull(procedure);

        if (procedure is not IDescribedProcedure)
        {
            throw new ArgumentException(
                $"{procedure.Procedure.ProcedureName} is no descriptor of the service layer's: a RequestProcedure or a CommandProcedure",
                nameof(procedure));
        }
    }

    /// <summary>
    /// Refuses, with an <see cref="ArgumentException"/>, a hook a procedure names that
    /// <paramref name="hooks"/> lacks; then, each hook it gives in turn, one that no procedure names,
    /// and one that is no hook, null or without its <c>Admits</c>.
    /// </summary>
    public static void CheckHooks<TService>(IEnumerable<IServiceProcedure<TService>> procedures, IReadOnlyDictionary<string, AdmissionHook> hooks)
    {
        var named = new HashSet<string>(StringComparer.Ordinal);

        foreach (var procedure in procedures)
        {
            foreach (var name in procedure.Admission.Hooks)
            {
                if (!hooks.ContainsKey(name))
                {
                    throw new ArgumentException($"{procedure.Procedure.ProcedureName} is admitted by the hook {name}, which the options do not give", nameof(hooks));
                }

                named.Add(name);
            }
        }

        foreach (var (name, hook) in hooks)
        {
            if (!named.Contains(name))
            {
                throw new ArgumentException($"the hook {name} is given, and no procedure names it", nameof(hooks));
            }

            if (hook?.Admits is null)
            {
                throw new ArgumentException($"the hook {name} admits by a function, Admits", nameof(hooks));
            }
        }
    }

    /// <summary>Refuses, with an <see cref="ArgumentException"/>, a descriptor the service does not hold.</summary>
    public static void CheckKnown<TService>(Dictionary<ProcedureAddress, IServiceProcedure<TService>> procedures, IServiceProcedure<TService> procedure)
    {
        if (!procedures.TryGetValue(procedure.Procedure.Address, out var held) || !ReferenceEquals(held, procedure))
        {
            throw new ArgumentException($"{procedure.Procedure.ProcedureName} is no procedure of this service", nameof(procedure));
        }
    }

    /// <summary>Whether a descriptor is a command's.</summary>
    public static bool IsCommand<TService>(IServiceProcedure<TService> procedure)
    {
        return procedure.Procedure.ProcedureKind == ProcedureKind.Command;
    }
}

/// <summary>A resolver's answer, as the service layer narrows it: a result, a failure its procedure lists, or a refusal.</summary>
internal sealed class ServiceResponseOf<TResult>(IResponse<TResult> response)
{
    public Task Answer(TResult result)
    {
        return response.Answer(result);
    }

    public Task Fail(IApplicationFailure failure, string detail)
    {
        ArgumentNullException.ThrowIfNull(failure);
        ArgumentNullException.ThrowIfNull(detail);

        return response.Fail(Failure.OfApplication(failure.Code, detail));
    }

    public Task Fail(AdmissionFailure refusal)
    {
        ArgumentNullException.ThrowIfNull(refusal);

        return response.Fail(refusal.Failure);
    }
}

/// <summary>A plain resolver's answer.</summary>
internal sealed class ServiceResponse<TResult, TFailure>(IResponse<TResult> response) : IServiceResponse<TResult, TFailure>
    where TFailure : IApplicationFailure
{
    private readonly ServiceResponseOf<TResult> _response = new(response);

    public Task Answer(TResult result)
    {
        return _response.Answer(result);
    }

    public Task Fail(TFailure failure, string detail = "")
    {
        return _response.Fail(failure, detail);
    }

    public Task Fail(AdmissionFailure refusal)
    {
        return _response.Fail(refusal);
    }
}

/// <summary>The answer of a resolver that notifies, which may subscribe first.</summary>
internal sealed class ServiceNotificationResponse<TResult, TFailure>(INotificationResponse<TResult> response) : IServiceNotificationResponse<TResult, TFailure>
    where TFailure : IApplicationFailure
{
    private readonly ServiceResponseOf<TResult> _response = new(response);

    public Task Answer(TResult result)
    {
        return _response.Answer(result);
    }

    public Task Fail(TFailure failure, string detail = "")
    {
        return _response.Fail(failure, detail);
    }

    public Task Fail(AdmissionFailure refusal)
    {
        return _response.Fail(refusal);
    }

    public Task<uint> RegisterNotification()
    {
        return response.RegisterNotification();
    }
}
