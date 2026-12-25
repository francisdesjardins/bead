using System.Collections.Concurrent;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace Bead.Tests;

/// <summary>
/// <see cref="ServiceManager"/>'s requesters: a call's options against the defaults, its
/// payload written, its answer decoded, its deprecation, and a command's close on timeout.
/// </summary>
public sealed partial class ServiceManagerTests
{
    private static readonly JsonSerializerOptions TraceJsonOptions = CreateTraceJsonOptions();

    // the echo on its way out, a procedure of its own
    private static readonly Procedure Old = Echo with
    {
        Deprecation = new ProcedureDeprecation { Message = "use echo" },
        ProcedureId = 70,
        ProcedureName = "old",
    };

    private static JsonSerializerOptions CreateTraceJsonOptions()
    {
        var resolver = new DefaultJsonTypeInfoResolver();

        resolver.Modifiers.Add((type) =>
        {
            if (type.Type == typeof(CancellationToken))
            {
                type.Properties.Clear();
            }
        });

        return new JsonSerializerOptions { IncludeFields = true, TypeInfoResolver = resolver };
    }

    // the procedure id of each request the link's server read, in order, the echo and the one
    // deprecated resolved there
    private static ConcurrentQueue<ushort> ReadBy(ServiceLink link)
    {
        var read = new ConcurrentQueue<ushort>();

        foreach (var procedure in new[] { Old, Echo })
        {
            link.Server.Services.GetRequestResolver(procedure, Answered())((request, response) =>
            {
                return response.Answer(request.Payload);
            });
        }

        link.Server.Router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Rx && envelope.Header is RequestHeader header)
            {
                read.Enqueue(header.ProcedureId);
            }
        };

        return read;
    }

    [Fact]
    public async Task Fills_what_the_options_leave_out_and_passes_a_destination_as_it_is()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var requester = new ServiceManager(router).GetRequest(Echo, Asked);
        var server = new RecordingRouter();
        var command = new ServiceManager(server).GetCommand(Echo, Asked).To(Handle);
        var closing = new ServiceManager(server, new ServiceManagerOptions
        {
            Defaults = new RequestDefaults { CloseOnTimeout = true },
        }).GetCommand(Echo, Asked).To(Handle);

        await requester(new Text("a")).WaitAsync(Patience, Cancelled);

        // a destination is the call's alone, passed on as it is, left out included
        await requester(new Text("a"), new RequestOptions { DestinationId = null }).WaitAsync(Patience, Cancelled);
        await requester(new Text("a"), new RequestOptions { DestinationId = 4, Timeout = TimeSpan.FromMilliseconds(10) }).WaitAsync(Patience, Cancelled);

        // a command's connection as `To` names it, and a close on timeout only where the call or the
        // defaults have one
        await command(new Text("a"), new CommandOptions { DestinationId = 2 }).WaitAsync(Patience, Cancelled);
        await closing(new Text("a")).WaitAsync(Patience, Cancelled);
        await closing(new Text("a"), new CommandOptions { CloseOnTimeout = false }).WaitAsync(Patience, Cancelled);

        Assert.Equal(
            [
                new ResolvedRequestOptions { Timeout = TimeoutDefault },
                new ResolvedRequestOptions { Timeout = TimeoutDefault },
                new ResolvedRequestOptions { DestinationId = 4, Timeout = TimeSpan.FromMilliseconds(10) },
            ],
            router.Requests.Select((sent) =>
            {
                return sent.Request.Options;
            }));
        Assert.Equal(
            [
                new ResolvedRequestOptions { ConnectionHandle = Handle, DestinationId = 2, Timeout = TimeoutDefault },
                new ResolvedRequestOptions { CloseOnTimeout = true, ConnectionHandle = Handle, Timeout = TimeoutDefault },
                new ResolvedRequestOptions { CloseOnTimeout = false, ConnectionHandle = Handle, Timeout = TimeoutDefault },
            ],
            server.Requests.Select((sent) =>
            {
                return sent.Request.Options;
            }));
    }

    [Fact]
    public async Task Calls_with_its_payload_then_its_options_in_one_call()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var manager = new ServiceManager(router);
        var request = manager.GetRequest(Echo, Asked);
        var news = manager.GetNotification(Echo, Notified());

        Assert.Equal(new Text("a"), await request(new Text("a")).WaitAsync(Patience, Cancelled));
        Assert.Equal(
            new Text("b"),
            await request(new Text("b"), new RequestOptions { Timeout = TimeSpan.FromMilliseconds(100) }).WaitAsync(Patience, Cancelled));

        await using var registration = await news.Register(
            new Text("c"),
            (_) =>
            {
                return Task.CompletedTask;
            },
            new RegistrationOptions { Timeout = TimeSpan.FromMilliseconds(200) }).WaitAsync(Patience, Cancelled);

        Assert.Equal(
            [
                (new Text("a"), TimeoutDefault),
                (new Text("b"), TimeSpan.FromMilliseconds(100)),
                (new Text("c"), TimeSpan.FromMilliseconds(200)),
            ],
            router.Requests.Select((sent) =>
            {
                return (sent.Payload, sent.Request.Options.Timeout);
            }));
    }

    [Fact]
    public async Task Sends_the_encoded_payload_with_the_resolved_options_and_decodes_the_answer()
    {
        var router = new RecordingRouter(RouterSide.Client);

        var echoed = await new ServiceManager(router).GetRequest(Echo, Asked)(new Text("hello"), new RequestOptions { Timeout = TimeSpan.FromMilliseconds(100) }).WaitAsync(Patience, Cancelled);

        Assert.Equal(new Text("hello"), echoed);

        var (payload, request) = Assert.Single(router.Requests);

        Assert.Equal(new Text("hello"), payload);
        Assert.Equal(
            new RouterRequest(Echo, new ResolvedRequestOptions { Timeout = TimeSpan.FromMilliseconds(100) }) { Series = Assert.Single(router.Declared).Series },
            request);
    }

    // a destination is a call's own, never a default: RequestDefaults has none
    [Fact]
    public async Task Takes_the_manager_defaults_where_the_call_says_nothing_and_its_token_as_given()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var requester = new ServiceManager(router, new ServiceManagerOptions
        {
            Defaults = new RequestDefaults { Timeout = TimeSpan.FromMilliseconds(50) },
        }).GetRequest(Echo, Asked);

        using var source = new CancellationTokenSource();

        await requester(new Text("a")).WaitAsync(Patience, Cancelled);
        await requester(new Text("b"), new RequestOptions
        {
            CancellationToken = source.Token,
            DestinationId = 2,
            Timeout = TimeSpan.FromMilliseconds(9),
        }).WaitAsync(Patience, Cancelled);

        // a manager given no defaults waits 5 s
        await new ServiceManager(router).GetRequest(Echo, Asked)(new Text("c")).WaitAsync(Patience, Cancelled);

        Assert.Equal(
            [
                new ResolvedRequestOptions { Timeout = TimeSpan.FromMilliseconds(50) },
                new ResolvedRequestOptions { CancellationToken = source.Token, DestinationId = 2, Timeout = TimeSpan.FromMilliseconds(9) },
                new ResolvedRequestOptions { Timeout = TimeoutDefault },
            ],
            router.Requests.Select((sent) =>
            {
                return sent.Request.Options;
            }));
    }

    [Fact]
    public async Task A_command_names_the_connection_it_goes_to()
    {
        var router = new RecordingRouter();
        var command = new ServiceManager(router).GetCommand(Echo, Asked);

        await command.To(Handle)(new Text("a")).WaitAsync(Patience, Cancelled);

        Assert.Equal(Handle, Assert.Single(router.Requests).Request.Options.ConnectionHandle);

        // ! a handle a caller whose nullable context is off leaves null is refused as the helper is
        // called, before anything goes
        Assert.Throws<ArgumentNullException>(() =>
        {
            _ = command.To(null!);
        });
        Assert.Single(router.Requests);
    }

    [Fact]
    public void A_command_options_carry_every_option_of_a_request()
    {
        var command = typeof(CommandOptions).GetProperties(BindingFlags.Public | BindingFlags.Instance).ToDictionary((property) =>
        {
            return property.Name;
        });

        // * CommandOptions repeats RequestOptions' members, which no record inheritance carries over
        Assert.All(typeof(RequestOptions).GetProperties(BindingFlags.Public | BindingFlags.Instance), (property) =>
        {
            Assert.True(command.TryGetValue(property.Name, out var same), $"CommandOptions lacks {property.Name}");
            Assert.Equal(property.PropertyType, same.PropertyType);
        });
    }

    // spec 16.10, 16.11
    [Fact]
    public void Makes_requests_and_notifications_on_a_client_router_alone_and_commands_on_a_server_router_alone()
    {
        var server = new RecordingRouter();
        var client = new RecordingRouter(RouterSide.Client);
        var onServer = new ServiceManager(server);
        var onClient = new ServiceManager(client);

        // what a maker refuses with, and its message
        static Exception RefusalOf(Action made)
        {
            return Assert.IsAssignableFrom<Exception>(Record.Exception(made));
        }

        ProcedureKind?[] kinds = [null, ProcedureKind.Request, ProcedureKind.Notifies, ProcedureKind.Command];
        Procedure[] every = [.. kinds.Select((kind) =>
        {
            return Echo with { ProcedureKind = kind };
        }), Echo with { ServiceId = 0 }];

        // * the side first, whatever the procedure: of every kind, and out of its range
        foreach (var procedure in every)
        {
            Assert.Equal("a server's router makes commands: GetCommand", Assert.IsType<InvalidOperationException>(RefusalOf(() =>
            {
                onServer.GetRequest(procedure, Asked);
            })).Message);
            Assert.Equal("only a client hears notifications; a server notifies them", Assert.IsType<InvalidOperationException>(RefusalOf(() =>
            {
                onServer.GetNotification(procedure, Notified());
            })).Message);
            Assert.Equal("a client's router makes requests: GetRequest", Assert.IsType<InvalidOperationException>(RefusalOf(() =>
            {
                onClient.GetCommand(procedure, Asked);
            })).Message);
        }

        // then spec 16.10's reasons, for the way of the maker of its side
        foreach (var kind in new[] { ProcedureKind.Request, ProcedureKind.Notifies })
        {
            Assert.Contains("is against its kind", Assert.IsType<ArgumentException>(RefusalOf(() =>
            {
                onServer.GetCommand(Echo with { ProcedureKind = kind }, Asked);
            })).Message, StringComparison.Ordinal);
        }

        Assert.Contains("is against its kind", Assert.IsType<ArgumentException>(RefusalOf(() =>
        {
            onClient.GetRequest(Echo with { ProcedureKind = ProcedureKind.Command }, Asked);
        })).Message, StringComparison.Ordinal);
        Assert.Contains("is against its kind", Assert.IsType<ArgumentException>(RefusalOf(() =>
        {
            onClient.GetNotification(Echo with { ProcedureKind = ProcedureKind.Command }, Notified());
        })).Message, StringComparison.Ordinal);

        foreach (var made in new Action[]
        {
            () =>
            {
                onServer.GetCommand(Echo with { ServiceId = 0 }, Asked);
            },
            () =>
            {
                onClient.GetRequest(Echo with { ServiceId = 0 }, Asked);
            },
            () =>
            {
                onClient.GetNotification(Echo with { ServiceId = 0 }, Notified());
            },
        })
        {
            Assert.Contains("is out of its range", Assert.IsType<ArgumentException>(RefusalOf(made)).Message, StringComparison.Ordinal);
        }

        // a maker refused declares nothing
        Assert.Empty(server.Declared);
        Assert.Empty(client.Declared);
        Assert.Empty(server.RegisteredNotifications);

        // each on its side's router
        onClient.GetRequest(Echo, Asked);
        onClient.GetNotification(Echo with { ProcedureId = 2 }, Notified());
        onServer.GetCommand(Echo, Asked);

        Assert.Equal(["echo", "echo"], client.Declared.Select((declared) =>
        {
            return declared.ProcedureName;
        }));
        Assert.Equal("echo", Assert.Single(server.Declared).ProcedureName);
    }

    [Fact]
    public async Task A_client_request_resolves_no_close_on_timeout()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var manager = new ServiceManager(router, new ServiceManagerOptions
        {
            Defaults = new RequestDefaults { CloseOnTimeout = true },
        });
        var seen = RecordDebug(manager);

        await manager.GetRequest(Echo, Asked)(new Text("a")).WaitAsync(Patience, Cancelled);

        // * a close on timeout is a command's alone: a client's request names no connection to close
        Assert.Null(Assert.Single(router.Requests).Request.Options.CloseOnTimeout);
        Assert.All(seen, (told) =>
        {
            Assert.Null(told.Event.Options?.CloseOnTimeout);
        });
    }

    // debugging 4.1.7
    [Fact]
    public async Task Hands_its_router_the_credential_a_call_presents_and_leaves_it_out_of_its_trace()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var manager = new ServiceManager(router);
        var seen = RecordDebug(manager);
        var jwt = Credential.Jwt("a.secret.token");
        var elsewhere = Credential.Elsewhere("Bearer secret");

        foreach (var credential in new[] { Credential.Opaque(), jwt, elsewhere })
        {
            await manager.GetRequest(Echo, Asked)(new Text("a"), new RequestOptions { Credential = credential }).WaitAsync(Patience, Cancelled);
        }

        await manager.GetRequest(Echo, Asked)(new Text("b")).WaitAsync(Patience, Cancelled);
        Assert.Equal(8, seen.Count);
        await manager.GetRequest(Echo, Asked)(new Text("c"), new RequestOptions { Credential = Credential.Jwt("a.b.c") }).WaitAsync(Patience, Cancelled);
        await manager.GetRequest(Echo, Asked)(new Text("d"), new RequestOptions { Credential = Credential.Elsewhere("Interop sub=ada") }).WaitAsync(Patience, Cancelled);

        Assert.Equal(
            [Credential.Opaque(), jwt, elsewhere, null, Credential.Jwt("a.b.c"), Credential.Elsewhere("Interop sub=ada")],
            router.Requests.Select((sent) =>
            {
                return sent.Request.Options.Credential;
            }));
        Assert.Equal(12, seen.Count);
        Assert.All(seen, (told) =>
        {
            Assert.NotNull(told.Event.Options);
            Assert.Null(told.Event.Options.Credential);
        });

        var serialized = JsonSerializer.Serialize(seen, TraceJsonOptions);

        Assert.Contains("\"ProcedureName\":\"echo\"", serialized, StringComparison.Ordinal);
        foreach (var secret in new[] { "secret", "a.secret.token", "Bearer secret", "a.b.c", "Interop sub=ada" })
        {
            Assert.DoesNotContain(secret, serialized, StringComparison.Ordinal);
        }
    }

    // debugging 4.1.9 and 4.2.2
    [Fact]
    public async Task Rethrows_what_the_router_rejects_with_and_tells_debug_its_failure_and_only_a_failure_one()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var manager = new ServiceManager(router);
        var seen = RecordDebug(manager);
        var requester = manager.GetRequest(Echo, Asked);
        var failure = new FailureException(
            Failure.OfProtocol(ProtocolCode.AccessDenied, "no") with { Relays = 2 },
            new FailureException.Raised(FailureOrigin.Peer, RouterSide.Server));

        // what is not a failure goes on as it is as well
        var reset = new IOException("reset");
        var lookalike = new IOException("reset");

        lookalike.Data["code"] = "ECONNRESET";
        lookalike.Data["scope"] = 0;

        router.Answer = (_) =>
        {
            return Task.FromException<RouterResult>(failure);
        };
        Assert.Same(failure, await Assert.ThrowsAsync<FailureException>(() =>
        {
            return requester(new Text("x")).WaitAsync(Patience, Cancelled);
        }));
        Assert.Equal<Exception?>(
            [null, failure],
            seen.Select((told) =>
            {
                return told.Error;
            }));
        // its code, its scope and its detail, the relays it crossed left out
        Assert.Equal(Failure.OfProtocol(ProtocolCode.AccessDenied, "no"), seen[1].Event.Rx);
        foreach (var reason in new[] { lookalike, reset })
        {
            router.Answer = (_) =>
            {
                return Task.FromException<RouterResult>(reason);
            };
            Assert.Same(reason, await Assert.ThrowsAsync<IOException>(() =>
            {
                return requester(new Text("x")).WaitAsync(Patience, Cancelled);
            }));
            Assert.Same(reason, seen[^1].Error);
            Assert.Null(seen[^1].Event.Rx);
        }

        Assert.Equal<Exception?>([null, failure, null, lookalike, null, reset], seen.Select((told) =>
        {
            return told.Error;
        }));
    }

    // spec 17.2.4; debugging 4.3
    [Fact]
    public async Task A_call_whose_value_does_not_write_fails_before_anything_goes_nothing_requested_traced_or_deprecated()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var manager = new ServiceManager(router);
        var seen = RecordDebug(manager);
        var deprecated = new List<Procedure>();
        var requester = manager.GetRequest(
            Echo with { Deprecation = new ProcedureDeprecation() },
            new RequestDependencies<Text, Text> { Serializer = new Unwritable() });

        manager.Deprecated += deprecated.Add;

        // * written before its trace and its deprecation: no call is made (spec 17.2, item 4)
        Assert.Equal("cannot write", (await Assert.ThrowsAsync<FormatException>(() =>
        {
            return requester(new Text("x")).WaitAsync(Patience, Cancelled);
        })).Message);
        Assert.Empty(seen);
        Assert.Empty(deprecated);
        Assert.Empty(router.Requests);
    }

    [Fact]
    public async Task Declares_its_requester_to_its_router_as_it_is_made_and_hands_each_of_its_calls_the_series_it_gave()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var requester = new ServiceManager(router).GetRequest(Echo, Asked);

        // declared once, as it is made, before any call
        var (procedureName, series) = Assert.Single(router.Declared);

        Assert.Equal("echo", procedureName);
        await requester(new Text("a")).WaitAsync(Patience, Cancelled);
        await requester(new Text("b")).WaitAsync(Patience, Cancelled);
        Assert.Single(router.Declared);
        Assert.Equal([true, true], router.Requests.Select((sent) =>
        {
            return ReferenceEquals(series, sent.Request.Series);
        }));
    }

    [Fact]
    public async Task A_deprecated_procedure_raises_deprecated_at_each_call_and_only_a_deprecated_one()
    {
        var manager = new ServiceManager(new RecordingRouter(RouterSide.Client));
        var seen = new List<Procedure>();
        var old = Echo with { Deprecation = new ProcedureDeprecation { Message = "use echo2" } };

        // present, even empty, is deprecated
        var empty = Echo with { Deprecation = new ProcedureDeprecation() };

        manager.Deprecated += seen.Add;

        var requester = manager.GetRequest(old, Asked);

        await requester(new Text("a")).WaitAsync(Patience, Cancelled);
        await requester(new Text("b")).WaitAsync(Patience, Cancelled);
        await manager.GetRequest(Echo, Asked)(new Text("c")).WaitAsync(Patience, Cancelled);
        await manager.GetRequest(empty, Asked)(new Text("d")).WaitAsync(Patience, Cancelled);

        Assert.Equal([old, old, empty], seen);
    }

    [Fact]
    public async Task A_Deprecated_listener_that_throws_is_reported_through_the_router_the_listeners_after_it_told_and_the_call_goes_on()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var manager = new ServiceManager(router);
        var thrown = new InvalidOperationException("a deprecated listener that throws");
        var seen = new List<Procedure>();
        var old = Echo with { Deprecation = new ProcedureDeprecation { Message = "use echo2" } };

        manager.Deprecated += (_) =>
        {
            throw thrown;
        };
        manager.Deprecated += seen.Add;

        var requester = manager.GetRequest(old, Asked);

        Assert.Equal(new Text("a"), await requester(new Text("a")).WaitAsync(Patience, Cancelled));
        Assert.Equal(new Text("b"), await requester(new Text("b")).WaitAsync(Patience, Cancelled));
        Assert.Equal([old, old], seen);
        Assert.Equal<(Exception, string?)>([(thrown, null), (thrown, null)], router.Reports);
    }

    // spec 9.0
    [Fact]
    public async Task A_call_a_deprecated_listener_makes_goes_behind_the_deprecated_call_it_was_told_of()
    {
        await using var link = await ServiceLink.Open();
        var read = ReadBy(link);
        var ask = link.Client.Services.GetRequest(Echo, Asked);
        var made = new TaskCompletionSource<Task<Text>>(TaskCreationOptions.RunContinuationsAsynchronously);

        link.Client.Services.Deprecated += (_) =>
        {
            made.SetResult(ask(new Text("made")));
        };

        Assert.Equal(new Text("old"), await link.Client.Services.GetRequest(Old, Asked)(new Text("old")).WaitAsync(Patience, Cancelled));
        Assert.Equal(new Text("made"), await (await made.Task.WaitAsync(Patience, Cancelled)).WaitAsync(Patience, Cancelled));
        Assert.Equal([Old.ProcedureId, Echo.ProcedureId], read);
    }

    // spec 9.0
    [Fact]
    public async Task A_call_a_deprecated_listener_makes_goes_behind_the_deprecated_call_it_was_told_of_one_made_within_a_telling()
    {
        await using var link = await ServiceLink.Open();
        var read = ReadBy(link);
        var old = link.Client.Services.GetRequest(Old, Asked);
        var ask = link.Client.Services.GetRequest(Echo, Asked);
        var calling = new TaskCompletionSource<Task<Text>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var made = new TaskCompletionSource<Task<Text>>(TaskCreationOptions.RunContinuationsAsynchronously);

        link.Client.Services.Deprecated += (_) =>
        {
            made.SetResult(ask(new Text("made")));
        };
        link.Client.Router.Error += (_) =>
        {
            if (!calling.Task.IsCompleted)
            {
                calling.SetResult(old(new Text("old")));
            }
        };

        // * bytes that are no envelope, which the client's router reports within a telling
        await link.Transport.Send(new TransportMessage(new byte[] { 0xff, 0xff, 0xff }, false), ServiceLink.Handle);

        Assert.Equal(new Text("old"), await (await calling.Task.WaitAsync(Patience, Cancelled)).WaitAsync(Patience, Cancelled));
        Assert.Equal(new Text("made"), await (await made.Task.WaitAsync(Patience, Cancelled)).WaitAsync(Patience, Cancelled));
        Assert.Equal([Old.ProcedureId, Echo.ProcedureId], read);
    }

    // spec 9.1
    [Fact]
    public async Task A_deprecated_call_whose_listener_disposes_of_its_router_goes()
    {
        await using var link = await ServiceLink.Open();
        var read = new TaskCompletionSource<ushort>(TaskCreationOptions.RunContinuationsAsynchronously);

        link.Server.Router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Rx && envelope.Header is RequestHeader header)
            {
                read.TrySetResult(header.ProcedureId);
            }
        };
        link.Client.Services.Deprecated += (_) =>
        {
            link.Client.Router.Dispose();
        };

        var calling = link.Client.Services.GetRequest(Old, Asked)(new Text("old"));

        Assert.Equal(Old.ProcedureId, await read.Task.WaitAsync(Patience, Cancelled));

        // settled one way or the other: failed by the dispose, or answered first
        await Task.WhenAny(calling).WaitAsync(Patience, Cancelled);
    }

    // debugging 4.3
    [Fact]
    public async Task A_deprecated_call_refused_as_it_is_made_is_told_deprecated_once()
    {
        await using var link = await ServiceLink.Open();
        var read = ReadBy(link);
        var told = new List<Procedure>();

        link.Client.Services.Deprecated += told.Add;

        var refused = await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return link.Client.Services.GetRequest(Old, Asked)(new Text("old"), new RequestOptions { Credential = Credential.Jwt("") }).WaitAsync(Patience, Cancelled);
        });

        Assert.StartsWith("a call that presents a JWT gives its token, a string", refused.Message, StringComparison.Ordinal);
        Assert.Equal([Old], told);
        Assert.Empty(read);
    }

    [Fact]
    public async Task A_command_unanswered_in_time_closes_its_connection_as_the_call_or_else_the_manager_says_nothing_else_does()
    {
        var router = new RecordingRouter();
        var closed = new List<string>();
        var late = new TimeoutException("unanswered in 10 ms");
        var refused = new FailureException(
            Failure.OfProtocol(ProtocolCode.ProcedureFailed),
            new FailureException.Raised(FailureOrigin.Peer, RouterSide.Server));
        Exception failure = late;
        var byDefault = new ServiceManager(router, new ServiceManagerOptions
        {
            CloseConnection = closed.Add,
            Defaults = new RequestDefaults { CloseOnTimeout = true },
        });
        var unlessAsked = new ServiceManager(router, new ServiceManagerOptions { CloseConnection = closed.Add });
        var unable = new ServiceManager(router, new ServiceManagerOptions
        {
            Defaults = new RequestDefaults { CloseOnTimeout = true },
        });

        // what the command fails with, the manager and the call's close on timeout given
        ValueTask<Exception?> Call((ServiceManager Manager, bool? CloseOnTimeout) call)
        {
            return Record.ExceptionAsync(() =>
            {
                return call.Manager.GetCommand(Echo, Asked).To(Handle)(new Text("run"), new CommandOptions { CloseOnTimeout = call.CloseOnTimeout }).WaitAsync(Patience, Cancelled);
            });
        }

        router.Answer = (_) =>
        {
            return Task.FromException<RouterResult>(failure);
        };

        // the call fails with what went wrong either way
        Assert.Same(late, await Call((byDefault, null)));
        Assert.Equal([Handle], closed);

        Assert.Same(late, await Call((byDefault, false)));
        Assert.Same(late, await Call((unlessAsked, null)));
        Assert.Same(late, await Call((unable, null)));
        Assert.Equal([Handle], closed);

        Assert.Same(late, await Call((unlessAsked, true)));
        Assert.Equal([Handle, Handle], closed);

        // an answer, even a refusal, is not silence; nor is a connection gone, or a caller that gave up
        foreach (var other in new Exception[] { refused, new DisconnectException("gone"), new OperationCanceledException() })
        {
            failure = other;

            Assert.Same(other, await Call((byDefault, null)));
        }

        Assert.Equal(2, closed.Count);
    }

    [Fact]
    public async Task A_command_unanswered_in_time_closes_its_connection_then_tells_debug_why_it_failed()
    {
        var late = new TimeoutException("no answer came in 10 milliseconds");
        var told = new List<string>();
        var router = new RecordingRouter
        {
            Answer = (_) =>
            {
                return Task.FromException<RouterResult>(late);
            },
        };
        var manager = new ServiceManager(router, new ServiceManagerOptions
        {
            CloseConnection = (connectionHandle) =>
            {
                told.Add($"closes {connectionHandle}");
            },
        });

        manager.Debug += (error, step) =>
        {
            Assert.Null(step.Rx);
            told.Add($"{step.Direction} {error?.Message ?? "sent"}");
        };

        Assert.Same(late, await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return manager.GetCommand(Echo, Asked).To(Handle)(new Text("run"), new CommandOptions { CloseOnTimeout = true })
                .WaitAsync(Patience, Cancelled);
        }));
        Assert.Equal(["Tx sent", $"closes {Handle}", "Rx no answer came in 10 milliseconds"], told);
    }

    [Fact]
    public async Task Get_command_asks_one_connection_as_a_server_request_does_and_tells_debug_it_is_a_command()
    {
        var router = new RecordingRouter();
        var manager = new ServiceManager(router);
        var seen = RecordDebug(manager);
        var command = manager.GetCommand(Echo, Asked);

        Assert.Equal(
            new Text("run"),
            await command.To(Handle)(new Text("run")).WaitAsync(Patience, Cancelled));
        Assert.Equal(Handle, Assert.Single(router.Requests).Request.Options.ConnectionHandle);
        Assert.Equal([(DebugDirection.Tx, DebugType.Command), (DebugDirection.Rx, DebugType.Command)], StepsOf(seen));
    }

    [Fact]
    public async Task Tells_debug_the_close_on_timeout_that_applies_the_call_or_else_the_manager_one()
    {
        var manager = new ServiceManager(new RecordingRouter(), new ServiceManagerOptions
        {
            CloseConnection = (_) =>
            {
            },
            Defaults = new RequestDefaults { CloseOnTimeout = true },
        });
        var seen = RecordDebug(manager);
        var command = manager.GetCommand(Echo, Asked).To(Handle);

        await command(new Text("run")).WaitAsync(Patience, Cancelled);
        await command(new Text("run"), new CommandOptions { CloseOnTimeout = false }).WaitAsync(Patience, Cancelled);

        Assert.Equal<bool?>(
            [true, false],
            seen
                .Where((told) =>
                {
                    return told.Event.Direction == DebugDirection.Tx;
                })
                .Select((told) =>
                {
                    return told.Event.Options?.CloseOnTimeout;
                }));
    }
}
