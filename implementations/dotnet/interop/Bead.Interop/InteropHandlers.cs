using System.Collections.Concurrent;
using System.Text.Json;
using Bead.Protobuf;

namespace Bead.Interop;

/// <summary>
/// The resolvers of Bead's interop service, its API <c>spec/interop-blueprint.json</c>, generated
/// into <c>Generated/InteropBead.cs</c>, and its behaviour <c>spec/interop-service.json</c>, as the
/// C# side answers them: what a client of any implementation calls, and what
/// <c>spec/conversations.json</c> plays against. Only the resolvers, the hook and the rules of
/// <c>checked</c> are written here.
/// </summary>
public static class InteropHandlers
{
    // constants

    // the question ask puts to its client's clock, and how long it waits for the answer; a
    // conversation's listener puts it too
    internal const string Question = "What time is it where you are?";

    private static readonly TimeSpan ClockTimeout = TimeSpan.FromSeconds(10);

    // checked's rules, as interop-service.json states them: 50 names at most, each of 1 to 3
    // characters, their sites as section 18 writes them
    private const int MostNames = 50;
    private const int FewestCharacters = 1;
    private const int MostCharacters = 3;

    // the most letters bytes answers: the longest string whose JSON answer, its length and two
    // quotation marks, a server's maximumPayloadBytes takes by default, 16,777,216 (spec 12.2)
    private const int MostLetters = 16_777_214;

    private static readonly ViolationRule NamesRequired = new() { RuleId = "required", Message = "value is required" };

    private static readonly ViolationRule MaxItems =
        new() { RuleId = "repeated.max_items", Message = "must contain no more than 50 item(s)", Bounds = Validators.BoundsOf("{\"max_items\":\"50\"}") };

    private static readonly ViolationRule MinLen =
        new() { RuleId = "string.min_len", Message = "must be at least 1 characters", Bounds = Validators.BoundsOf("{\"min_len\":\"1\"}") };

    private static readonly ViolationRule MaxLen =
        new() { RuleId = "string.max_len", Message = "must be at most 3 characters", Bounds = Validators.BoundsOf("{\"max_len\":\"3\"}") };

    // checked's validator, its rules judged into a sink as a generated one's are: the violations a
    // detail of its bound carries, the rest counted
    private static readonly RequestValidator<JsonElement> CheckedValidator = Validators.Of<JsonElement>(JudgeChecked);

    // * checked, its descriptor made again from the generated one with its rules: the blueprint binds
    // json, whose rules are a function its side is given (spec 18.1)
    private static readonly RequestProcedure<InteropProcedures, JsonElement, JsonElement, NoFailure> Checked = new(
        InteropProcedures.Checked.Procedure,
        InteropProcedures.Checked.Bindings with { Validate = CheckedRules });

    // the interop service's procedures: the generated ones, checked made again with its rules, so
    // one service server answers them all, as the TypeScript side's does
    private static readonly IReadOnlyList<IServiceProcedure<InteropProcedures>> Procedures = [.. InteropProcedures.All.Select((procedure) =>
    {
        return ReferenceEquals(procedure, InteropProcedures.Checked) ? Checked : procedure;
    })];

    // helpers

    private static JsonElement Null
    {
        get
        {
            return JsonSerializer.SerializeToElement<object?>(null);
        }
    }

    // the name a call's session holds: the one login gave its connection's session, or the sub of
    // its credential's data, a JWT's claims set or what the ELSEWHERE verifier gave
    private static string? NameOf(CallSession? session)
    {
        return session?.Data switch
        {
            string name => name,
            JsonElement { ValueKind: JsonValueKind.Object } data when data.TryGetProperty("sub", out var sub) && sub.ValueKind == JsonValueKind.String => sub.GetString(),
            _ => null,
        };
    }

    // whether a session names a role: the name login gave, or one of its claims' roles
    private static bool NamesRole(CallSession? session, string role)
    {
        return session?.Data switch
        {
            string name => name == role,
            JsonElement { ValueKind: JsonValueKind.Object } data when data.TryGetProperty("roles", out var roles) && roles.ValueKind == JsonValueKind.Array => roles.EnumerateArray().Any((each) =>
            {
                return each.ValueKind == JsonValueKind.String && each.GetString() == role;
            }),
            _ => false,
        };
    }

    // a credential's session's identifier, as endSession takes it: an object of these members alone,
    // each a string — {"issuer","sub"} or {"issuer","sid"}, a JWT's; {"id"}, an ELSEWHERE's
    private static SessionIdentifier IdentifierOf(JsonElement request)
    {
        var members = request.ValueKind == JsonValueKind.Object
            ? request.EnumerateObject().ToDictionary(
                (member) =>
                {
                    return member.Name;
                },
                (member) =>
                {
                    return member.Value;
                },
                StringComparer.Ordinal)
            : [];

        if (members.Values.Any((value) =>
        {
            return value.ValueKind != JsonValueKind.String;
        }))
        {
            throw new ArgumentException("endSession names a credential's session by strings alone", nameof(request));
        }

        string StringOf(string name)
        {
            return members[name].GetString()!;
        }

        return members.Keys.Order(StringComparer.Ordinal).ToList() switch
        {
            ["issuer", "sub"] => new SessionIdentifier { Issuer = StringOf("issuer"), Sub = StringOf("sub") },
            ["issuer", "sid"] => new SessionIdentifier { Issuer = StringOf("issuer"), Sid = StringOf("sid") },
            ["id"] => new SessionIdentifier { Id = StringOf("id") },
            _ => throw new ArgumentException("endSession names a credential's session by {issuer, sub}, {issuer, sid} or {id}", nameof(request)),
        };
    }

    // the names checked is given: an object holding names, an array of strings, its other members
    // aside; none for anything else
    private static List<string>? NamesOf(JsonElement request)
    {
        if (request.ValueKind != JsonValueKind.Object
            || !request.TryGetProperty("names", out var names)
            || names.ValueKind != JsonValueKind.Array)
        {
            return null;
        }

        var held = new List<string>(names.GetArrayLength());

        foreach (var name in names.EnumerateArray())
        {
            if (name.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            held.Add(name.GetString()!);
        }

        return held;
    }

    /// <summary>
    /// The rules of <c>checked</c>, by hand, as section 18 judges a request's: <c>names</c> holds 50
    /// items at most, then each item 1 character at least and 3 at most, counted as code points; a
    /// request that is no such object breaks <c>required</c> at <c>names</c>, alone. A judging under
    /// failFast stops at its first violation.
    /// </summary>
    internal static Judged CheckedRules(JsonElement request, ValidateOptions options)
    {
        return CheckedValidator(request, options);
    }

    // checked's rules into its sink, in 18.5's order: names' own, then each name's
    private static bool JudgeChecked(JsonElement request, IViolationSink sink)
    {
        var names = NamesOf(request);

        sink.Enter("names");

        if (names is null)
        {
            return sink.Add(NamesRequired, request);
        }

        if (names.Count > MostNames && sink.Add(MaxItems, names))
        {
            return true;
        }

        sink.Leave();

        for (var index = 0; index < names.Count; index += 1)
        {
            var name = names[index];
            var length = Validators.CodePointLength(name);

            sink.EnterIndex("names", index);

            if (length < FewestCharacters && sink.Add(MinLen, name))
            {
                return true;
            }

            if (length > MostCharacters && sink.Add(MaxLen, name))
            {
                return true;
            }

            sink.Leave();
        }

        return false;
    }

    // the issuer endSessionsOf takes: an object of this member alone, a string — {"issuer"}
    internal static string IssuerOf(JsonElement request)
    {
        if (request.ValueKind != JsonValueKind.Object
            || request.EnumerateObject().Count() != 1
            || !request.TryGetProperty("issuer", out var issuer)
            || issuer.ValueKind != JsonValueKind.String)
        {
            // * the words of verifiers.endSessionsOf's refusal, as the TypeScript side throws them
            throw new ArgumentException("endSessionsOf names an issuer by {\"issuer\"} alone, a string");
        }

        return issuer.GetString()!;
    }

    // the destination register names: an integer from 1 to 2³² − 1, however its JSON writes it, 12.0
    // among them, which GetUInt32 refuses; a throw otherwise, which its server answers with
    // PROCEDURE_FAILED
    private static uint DestinationOf(JsonElement payload)
    {
        var given = payload.TryGetProperty("destination", out var named) && named.ValueKind == JsonValueKind.Number
            ? named.GetDouble()
            : double.NaN;

        if (!double.IsInteger(given) || given < 1 || given > uint.MaxValue)
        {
            throw new ArgumentException("destination is an integer from 1 to 4294967295", nameof(payload));
        }

        return (uint)given;
    }

    // the audience register gives, a string, none when not given; a throw as DestinationOf's
    private static string? AudienceOf(JsonElement payload)
    {
        if (!payload.TryGetProperty("audience", out var given))
        {
            return null;
        }

        return given.ValueKind == JsonValueKind.String
            ? given.GetString()
            : throw new ArgumentException("audience is a string", nameof(payload));
    }

    // a duration a payload gives, in milliseconds, held as spec 1.4 holds one given: rounded, and
    // refused under a millisecond or past 2³¹ − 1, as given, by a throw its server answers with
    // PROCEDURE_FAILED; none when not given
    private static TimeSpan? DurationOf(JsonElement payload, string name)
    {
        if (!payload.TryGetProperty(name, out var given))
        {
            return null;
        }

        return HeldOf(given, name);
    }

    // a number of milliseconds a payload gives, held as spec 1.4 holds a duration: the double must lie
    // from 1 to 2³¹ − 1 as given, before a TimeSpan takes it, and is rounded to the nearest whole
    // millisecond, a half up. Any other value, null and no number included, is a throw its server
    // answers with PROCEDURE_FAILED (decision 0004)
    private static TimeSpan HeldOf(JsonElement given, string name)
    {
        if (given.ValueKind != JsonValueKind.Number)
        {
            throw new ArgumentException($"{name} is a number of milliseconds", name);
        }

        var milliseconds = given.GetDouble();

        if (!(milliseconds >= 1 && milliseconds <= int.MaxValue))
        {
            throw new ArgumentOutOfRangeException(name, $"{name} is a number of milliseconds from 1 to 2147483647");
        }

        return Clocks.AssertHeldFinite((name, name), TimeSpan.FromMilliseconds(milliseconds));
    }

    // definition

    /// <summary>
    /// The interop service, served whole on <paramref name="server"/> by one service server,
    /// <c>checked</c> with its rules among its procedures, its resolvers registered and offered
    /// there. The calls to <c>slow</c> each connection cancelled are counted per
    /// connection, for <c>cancellations</c> to answer, but those of a <c>slow</c> deaf to its signal,
    /// <c>heeds: false</c>, or answered first, <c>answersFirst: true</c>; a session holds the name its <c>login</c>
    /// gave, which <c>whoami</c> answers from its call's session, as it answers a credential's
    /// <c>sub</c>; the ticks of <c>ticks</c> and <c>tick</c> are held per connection and per
    /// session, its call's. A connection registers itself as a destination of the server's relay by
    /// <c>register</c>, with the audience it verifies, whoever it is; the destinations it registered
    /// are kept by their id, each with the connection that registered it, and one whose connection
    /// closed is registered anew in its place by the next <c>register</c> that names it.
    /// <c>unregister</c> takes out the one its caller's connection registered last. <c>endSession</c> ends
    /// a credential's session on every connection that keeps it, and nothing else;
    /// <c>endSessionsOf</c>, every credential's session of an issuer alike. One service a server:
    /// the counts are its connections'.
    /// </summary>
    public static ServiceServer<InteropProcedures> Offer(IBeadServer<string> server)
    {
        ArgumentNullException.ThrowIfNull(server);

        var sessionManager = server.Sessions;
        var router = server.Router;

        // * the generated server's own body, over its procedures and checked with its rules
        var interop = new ServiceServer<InteropProcedures>(Procedures, new ServiceServerOptions<InteropProcedures>
        {
            Admissions = new InteropAdmissions
            {
                Known = new AdmissionHook
                {
                    Admits = (request) =>
                    {
                        return NameOf(request.Session) switch
                        {
                            "ada" or "grace" => true,
                            "breaks" => throw new InvalidOperationException("this admission breaks, on purpose"),
                            _ => false,
                        };
                    },
                    Detail = "this procedure knows nobody of that name",
                },
                Nobody = new AdmissionHook
                {
                    Admits = (_) =>
                    {
                        return false;
                    },
                    Detail = "this procedure admits nobody",
                },
                Writer = new AdmissionHook
                {
                    Admits = (request) =>
                    {
                        return NameOf(request.Session) == "ada";
                    },
                    Detail = "this procedure lets writers alone in",
                },
            },
        });

        var cancellations = new ConcurrentDictionary<string, int>();

        // by connection and session, its call's — none for its connection's — the ticks held
        var holds = new Dictionary<(string ConnectionHandle, SessionIdentifier? Session), List<Hold>>();

        // by destination, its registration and the connection that registered it, in the order registered
        var registered = new OrderedDictionary<uint, (string ConnectionHandle, DestinationRegistration Registration)>();

        interop.On(InteropProcedures.Echo, (request, response) =>
        {
            return response.Answer(request.Payload);
        });

        interop.On(InteropProcedures.Fail, (_, response) =>
        {
            return response.Fail(InteropFailures.Fail.OnPurpose, "this procedure fails, on purpose");
        });

        // cancelled first, it answers all the same, an answer its router must not send; it waits on
        // its server's clock. Deaf, heeds false, it waits on its timer alone and counts no
        // cancellation; answersFirst, it answers at once, then waits before it settles, its resolver
        // outliving its call (spec 9.2, step 3); any other member is ignored. Its milliseconds are
        // held first, before it answers or waits, and the held number is what it waits and answers
        interop.On(InteropProcedures.Slow, async (request, response) =>
        {
            if (!request.Payload.TryGetProperty("milliseconds", out var given))
            {
                throw new ArgumentException("slow takes its pause as {\"milliseconds\"}, a number of milliseconds");
            }

            var held = HeldOf(given, "milliseconds");
            var milliseconds = (long)held.TotalMilliseconds;
            var isHeeding = !(request.Payload.TryGetProperty("heeds", out var heeds) && heeds.ValueKind == JsonValueKind.False);
            var isAnsweringFirst = request.Payload.TryGetProperty("answersFirst", out var answersFirst) && answersFirst.ValueKind == JsonValueKind.True;

            if (isAnsweringFirst)
            {
                await response.Answer(JsonSerializer.SerializeToElement(milliseconds));
            }

            try
            {
                await Task.Delay(held, router.Clock, isHeeding ? request.Signal : CancellationToken.None);
            }
            catch (OperationCanceledException)
            {
                // answered first, its call ended before: nothing was cancelled
                if (!isAnsweringFirst)
                {
                    cancellations.AddOrUpdate(
                        request.ConnectionHandle,
                        1,
                        (_, count) =>
                        {
                            return count + 1;
                        });
                }
            }

            if (!isAnsweringFirst)
            {
                await response.Answer(JsonSerializer.SerializeToElement(milliseconds));
            }
        });

        interop.On(InteropProcedures.Cancellations, (request, response) =>
        {
            return response.Answer(JsonSerializer.SerializeToElement(cancellations.GetValueOrDefault(request.ConnectionHandle)));
        });

        // its hook admits nobody: the resolver is never reached
        interop.On(InteropProcedures.Denied, (_, response) =>
        {
            return response.Answer(Null);
        });

        interop.On(InteropProcedures.Broken, (_, _) =>
        {
            throw new InvalidOperationException("this procedure breaks, on purpose");
        });

        interop.On(InteropProcedures.Guarded, (request, response) =>
        {
            return response.Answer(request.Payload);
        });

        // its first rule admits nobody: the resolver is never reached
        interop.On(InteropProcedures.Barred, (_, response) =>
        {
            return response.Answer(Null);
        });

        // its length checked before it builds its answer: its router hands the payload in its
        // canonical form, so 3.0 and 3e0 come as 3, and -0 as 0 (spec 17.6)
        interop.On(InteropProcedures.Bytes, (request, response) =>
        {
            if (!request.Payload.TryGetProperty("length", out var given)
                || given.ValueKind != JsonValueKind.Number
                || !given.TryGetInt32(out var length)
                || length < 0
                || length > MostLetters)
            {
                throw new ArgumentException("bytes takes {\"length\"}, a whole number from 0 to 16,777,214");
            }

            return response.Answer(JsonSerializer.SerializeToElement(new string('x', length)));
        });

        // the server asks its client back, by a command, before it answers
        interop.On(InteropProcedures.Ask, async (request, response) =>
        {
            var time = await interop.CommandOf(InteropProcedures.Clock, request.ConnectionHandle)(
                JsonSerializer.SerializeToElement(Question),
                new CommandOptions { Timeout = ClockTimeout });

            await response.Answer(time);
        });

        // held, it subscribes its requester first, then answers once its ticks notified
        interop.On(InteropProcedures.Ticks, async (request, response) =>
        {
            var isObject = request.Payload.ValueKind == JsonValueKind.Object;
            var hold = isObject && request.Payload.TryGetProperty("hold", out var held) ? held.GetInt32() : 0;
            var fail = isObject && request.Payload.TryGetProperty("fail", out var failing) && failing.ValueKind == JsonValueKind.True;

            if (hold < 1)
            {
                await response.Answer(Null);

                return;
            }

            await response.RegisterNotification();

            var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var answered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            lock (holds)
            {
                var place = (request.ConnectionHandle, request.Session?.Identifier);

                if (!holds.TryGetValue(place, out var connectionHolds))
                {
                    connectionHolds = [];
                    holds[place] = connectionHolds;
                }

                connectionHolds.Add(new Hold(
                    () =>
                    {
                        released.TrySetResult();

                        return answered.Task;
                    },
                    hold));
            }

            await released.Task;

            try
            {
                await (fail ? response.Fail(InteropFailures.Ticks.OnPurpose, "this procedure fails, on purpose") : response.Answer(Null));
            }
            finally
            {
                answered.TrySetResult();
            }
        });

        // notifies the subscription its call's session holds on its own connection, or, given a role,
        // each one there whose session names it, then lets the ticks of its call's session it was the
        // last for answer, before it does
        interop.On(InteropProcedures.Tick, async (request, response) =>
        {
            var connectionHandle = request.ConnectionHandle;
            var session = request.Session?.Identifier;
            var key = request.Payload.TryGetProperty("key", out var given) ? given.GetString() : null;
            var role = request.Payload.TryGetProperty("role", out var named) ? named.GetString() : null;
            var due = new List<Hold>();

            // its notifier to one connection, made as the generated server's To makes it
            await interop.NotifierOf(InteropProcedures.Ticks, Recipients.To(connectionHandle))(
                request.Payload.GetProperty("value"),
                new NotifyOptions
                {
                    Filter = (subscriber) =>
                    {
                        return role is null ? subscriber.Session?.Identifier == session : NamesRole(subscriber.Session, role);
                    },
                    Key = key,
                });

            lock (holds)
            {
                foreach (var held in holds.GetValueOrDefault((connectionHandle, session)) ?? [])
                {
                    held.Remaining -= 1;

                    if (held.Remaining == 0)
                    {
                        due.Add(held);
                    }
                }

                holds.GetValueOrDefault((connectionHandle, session))?.RemoveAll((held) =>
                {
                    return held.Remaining == 0;
                });
            }

            await Task.WhenAll(due.Select((held) =>
            {
                return held.Release();
            }));
            await response.Answer(Null);
        });

        // a new session each time, as the one it replaces ends: its token is drawn anew, whatever its
        // call presents. A timeout not given is left out, for the sessions' default, without end
        interop.On(InteropProcedures.Login, (request, response) =>
        {
            var name = request.Payload.GetProperty("name").GetString();

            sessionManager.Set(sessionManager.Create(request.ConnectionHandle) with
            {
                ConnectionInactivityTimeout = DurationOf(request.Payload, "connectionTimeout"),
                Data = name,
                SessionInactivityTimeout = DurationOf(request.Payload, "sessionTimeout"),
            });

            return response.Answer(JsonSerializer.SerializeToElement(name));
        });

        // ended before it answers, so its answer — or the failure ending a subscription — announces it.
        // A call in a credential's session is refused ACCESS_DENIED, never SESSION_REQUIRED, which
        // would have its client withdraw a credential that holds
        interop.On(InteropProcedures.Logout, (request, response) =>
        {
            if (request.Session?.Identifier is not null)
            {
                return response.Fail(AdmissionFailure.AccessDenied("a call in a credential's session ends no connection's session"));
            }

            sessionManager.Delete(request.ConnectionHandle);

            return response.Answer(Null);
        });

        // the name its call's session holds, which may be another than its connection's holds now
        interop.On(InteropProcedures.Whoami, (request, response) =>
        {
            return response.Answer(JsonSerializer.SerializeToElement(NameOf(request.Session)));
        });

        // its caller's connection, as the destination it names, whoever calls; looked up and
        // registered under one lock, so two registers of one destination cannot both pass: one
        // registered already whose connection is open, or that is no connection's, is the caller's to
        // hear about, not a mistake of the server's; one whose connection closed is registered anew,
        // in its place at once
        interop.On(InteropProcedures.Register, (request, response) =>
        {
            var destinationId = DestinationOf(request.Payload);
            var audience = AudienceOf(request.Payload);
            var timeout = DurationOf(request.Payload, "timeout");
            bool isTaken;

            lock (registered)
            {
                var isRegistered = router.Destinations().Any((destination) =>
                {
                    return destination.DestinationId == destinationId;
                });
                var replaced = registered.TryGetValue(destinationId, out var held) ? held.Registration : null;

                isTaken = isRegistered && replaced?.Destination.IsClosed != true;

                if (!isTaken)
                {
                    var registration = router.RegisterDestination(
                        new ConnectionTarget(request.ConnectionHandle),
                        new DestinationOptions
                        {
                            Audience = audience,
                            DestinationId = destinationId,
                            Replaces = isRegistered ? replaced : null,
                            Timeout = timeout,
                        });

                    // ! taken out first, so the order kept is the order registered, the last one its connection's
                    registered.Remove(destinationId);
                    registered[destinationId] = (request.ConnectionHandle, registration);
                }
            }

            if (isTaken)
            {
                return response.Fail(InteropFailures.Register.RegisteredAlready, "that destination is registered already");
            }

            return response.Answer(JsonSerializer.SerializeToElement(destinationId));
        });

        // the destination its caller's connection registered last, taken out and forgotten
        interop.On(InteropProcedures.Unregister, (request, response) =>
        {
            var isTakenOut = false;

            lock (registered)
            {
                var own = registered.LastOrDefault((entry) =>
                {
                    return entry.Value.ConnectionHandle == request.ConnectionHandle;
                });

                if (own.Value.Registration is { } registration)
                {
                    registered.Remove(own.Key);
                    isTakenOut = registration.Unregister();
                }
            }

            return response.Answer(JsonSerializer.SerializeToElement(isTakenOut));
        });

        // a credential's session ended by its identifier, on every connection that keeps it, and
        // nothing else: a credential that still holds opens it anew
        interop.On(InteropProcedures.EndSession, async (request, response) =>
        {
            await router.EndSession(IdentifierOf(request.Payload));
            await response.Answer(Null);
        });

        // every credential's session of an issuer ended by that issuer, on every connection that
        // keeps one, and nothing else: a credential that still holds opens its session anew
        interop.On(InteropProcedures.EndSessionsOf, async (request, response) =>
        {
            await router.EndSessionsOf(IssuerOf(request.Payload));
            await response.Answer(Null);
        });

        // checked's resolver counts the names its rules took
        interop.On(Checked, (request, response) =>
        {
            return response.Answer(JsonSerializer.SerializeToElement(NamesOf(request.Payload)!.Count));
        });

        interop.Offer(server);

        return interop;
    }

    /// <summary>What a client of the interop service answers its server: the <c>clock</c> command, <c>"noon"</c>.</summary>
    public static void OfferClient(InteropClient interop)
    {
        ArgumentNullException.ThrowIfNull(interop);

        interop.On(InteropProcedures.Clock, (_, response) =>
        {
            return response.Answer(JsonSerializer.SerializeToElement("noon"));
        });
    }

    // a ticks answer held: the ticks it waits for still, and what lets it answer, then says it did
    private sealed class Hold(Func<Task> release, int remaining)
    {
        public int Remaining { get; set; } = remaining;

        public Task Release()
        {
            return release();
        }
    }
}
