using System.Runtime.CompilerServices;
using Bead.Transcoding.V1;
using Google.Protobuf.WellKnownTypes;

namespace Bead.Transcoding.Tests;

/// <summary>
/// The Transcoding service of <c>spec/transcoding.proto</c>, in process, as <c>transcoding.json</c>'s
/// <c>service</c> states each procedure: one server over a joined transport of an in-memory transport,
/// its verifier of <c>ELSEWHERE</c> taking <c>Bearer good</c> as the session <c>ada</c>, and no JWT
/// verifier; its counts the exchanges wait on.
/// </summary>
internal sealed class TranscodingService : IAsyncDisposable
{
    // how long ticks waits for its notifications to leave before it ends its subscription, at most
    private static readonly TimeSpan TicksPatience = TimeSpan.FromSeconds(5);

    private readonly Lock _gate = new();
    private readonly List<string> _refused = [];
    private int _hanging;
    private int _cancelled;
    private int _requires;
    private int _reported;
    private TranscodingServer? _transcoding;

    private TranscodingService(MemoryTransportServer memory, Server<string> server)
    {
        Memory = memory;
        Server = server;
    }

    /// <summary>The in-memory transport its gateway connects to, joined.</summary>
    public MemoryTransportServer Memory { get; }

    /// <summary>The server, its one router.</summary>
    public Server<string> Server { get; }

    /// <summary>Notifies each subscriber of watch with <paramref name="remaining"/>, as the server's service does.</summary>
    public Task Watched(int remaining)
    {
        return _transcoding!.Notify.Watch(new Tick { Remaining = remaining });
    }

    /// <summary>The calls of hang its resolver took.</summary>
    public int Hanging
    {
        get
        {
            lock (_gate)
            {
                return _hanging;
            }
        }
    }

    /// <summary>The calls of hang that ended cancelled.</summary>
    public int Cancelled
    {
        get
        {
            lock (_gate)
            {
                return _cancelled;
            }
        }
    }

    /// <summary>The calls of require its resolver took.</summary>
    public int Requires
    {
        get
        {
            lock (_gate)
            {
                return _requires;
            }
        }
    }

    /// <summary>The failures its server reported on its error (spec 9.0).</summary>
    public int Reported
    {
        get
        {
            lock (_gate)
            {
                return _reported;
            }
        }
    }

    /// <summary>The detail of each command of ask that failed, in their order.</summary>
    public IReadOnlyList<string> Refused
    {
        get
        {
            lock (_gate)
            {
                return [.. _refused];
            }
        }
    }

    /// <summary>The service offered on a server of its own, its in-memory transport started.</summary>
    public static async Task<TranscodingService> Start()
    {
        var memory = new MemoryTransportServer();
        var server = new Server<string>(new JoinedTransportServer([memory]), new ServerOptions
        {
            Credentials = new Credentials
            {
                Verify = (carried, _) =>
                {
                    return ValueTask.FromResult(carried switch
                    {
                        "Bearer good" => new ElsewhereSession { Id = "ada" },
                        "Bearer reader" => new ElsewhereSession { Id = "reader" },
                        _ => null,
                    });
                },
            },
        });
        var service = new TranscodingService(memory, server);

        service.Offer();
        await memory.Start();

        return service;
    }

    public async ValueTask DisposeAsync()
    {
        await Server.DisposeAsync();
        await Memory.DisposeAsync();
    }

    private void Offer()
    {
        var transcoding = new TranscodingServer(new ServiceServerOptions<TranscodingProcedures>
        {
            Admissions = new TranscodingAdmissions
            {
                Writer = new AdmissionHook
                {
                    Admits = (request) => { return request.Session?.Identifier?.Id == "ada"; },
                    Detail = "writers alone",
                },
            },
        });

        _transcoding = transcoding;

        var sent = new Dictionary<string, int>(StringComparer.Ordinal);
        var cancelled = new HashSet<string>(StringComparer.Ordinal);

        Server.Router.Error += (_, _) =>
        {
            lock (_gate)
            {
                _reported += 1;
            }
        };

        // * the notifications the server sent, by connection, and the cancels it received, which
        // ticks waits on before it ends its subscription, so none is dropped behind its failure
        // (spec 11.7)
        Server.Router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Tx && envelope.Header is NotificationHeader)
            {
                lock (sent)
                {
                    sent[envelope.ConnectionHandle] = sent.GetValueOrDefault(envelope.ConnectionHandle) + 1;
                    Monitor.PulseAll(sent);
                }
            }
            else if (direction == DebugDirection.Rx && envelope.Header is CancelHeader)
            {
                lock (sent)
                {
                    cancelled.Add(envelope.ConnectionHandle);
                    Monitor.PulseAll(sent);
                }
            }
        };

        transcoding.On(TranscodingProcedures.Echo, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        transcoding.On(TranscodingProcedures.EchoEdges, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        transcoding.On(TranscodingProcedures.GetBook, (request, response) =>
        {
            return response.Answer(new Book { Name = request.Payload.Name, Title = "A tale", Pages = request.Payload.Revision });
        });
        transcoding.On(TranscodingProcedures.ListBooks, (request, response) =>
        {
            var parent = request.Payload.Parent;

            return response.Answer(new ListBooksResponse
            {
                Books =
                {
                    new Book { Name = $"{parent}/books/a", Title = "A" },
                    new Book { Name = $"{parent}/books/b", Title = "B" },
                },
            });
        });
        transcoding.On(TranscodingProcedures.UpdateBook, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        transcoding.On(TranscodingProcedures.ArchiveBook, (_, response) =>
        {
            return response.Answer(new Empty());
        });
        transcoding.On(TranscodingProcedures.ListOperations, (request, response) =>
        {
            return response.Answer(new ListOperationsResponse { Operations = { new Operation { Name = request.Payload.Name + "/a" } } });
        });
        transcoding.On(TranscodingProcedures.GetOperation, (request, response) =>
        {
            return response.Answer(new Operation { Name = request.Payload.Name, Done = true });
        });
        transcoding.On(TranscodingProcedures.Judge, (_, response) =>
        {
            return response.Answer(new Empty());
        });
        transcoding.On(TranscodingProcedures.Ticks, async (request, response) =>
        {
            var from = request.Payload.From;
            var connectionHandle = request.ConnectionHandle;
            int before;

            lock (sent)
            {
                before = sent.GetValueOrDefault(connectionHandle);
            }

            await response.Answer(new TicksResponse { Ticks = from });

            for (var remaining = from - 1; remaining >= 0; remaining -= 1)
            {
                await transcoding.Notify.Ticks(new Tick { Remaining = remaining }, new NotifyOptions
                {
                    Filter = (subscriber) =>
                    {
                        return subscriber.ConnectionHandle == connectionHandle;
                    },
                });
            }

            // until its notifications left, its client cancelled, or its patience ran: past it, it
            // ends the subscription as it would have
            await Task.Run(() =>
            {
                var until = DateTime.UtcNow + TicksPatience;

                lock (sent)
                {
                    while (sent.GetValueOrDefault(connectionHandle) - before < from && !cancelled.Contains(connectionHandle) && DateTime.UtcNow < until)
                    {
                        Monitor.Wait(sent, TimeSpan.FromMilliseconds(100));
                    }
                }
            });
            await Server.Router.DropSubscriptions(connectionHandle, Failure.OfApplication(2));
        });
        transcoding.On(TranscodingProcedures.Watch, (_, response) =>
        {
            return response.Answer(new Empty());
        });
        transcoding.On(TranscodingProcedures.Raw, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        transcoding.On(TranscodingProcedures.Text, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        transcoding.On(TranscodingProcedures.Json, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        transcoding.On(TranscodingProcedures.Fail, (request, response) =>
        {
            var detail = request.Payload.Detail;

            // * a detail of `unlisted` asks COUNTED, a failure of the catalogue that `fail` does not list
            return response.Fail(detail == "unlisted" ? FailOf(2) : TranscodingFailures.Fail.Refused, detail);
        });
        transcoding.On(TranscodingProcedures.WhoAmI, (request, response) =>
        {
            return response.Answer(new WhoAmIResponse { Session = request.Session?.Identifier?.Id ?? "" });
        });
        transcoding.On(TranscodingProcedures.Ask, async (request, response) =>
        {
            var code = 0;

            try
            {
                await transcoding.To(request.ConnectionHandle).Command.Answer(new Empty());
            }
            catch (FailureException failed)
            {
                code = failed.Code;

                lock (_gate)
                {
                    _refused.Add(failed.Detail);
                }
            }

            await response.Answer(new AskResponse { Code = code });
        });
        transcoding.On(TranscodingProcedures.Hang, async (request, _) =>
        {
            lock (_gate)
            {
                _hanging += 1;
            }

            try
            {
                await Task.Delay(System.Threading.Timeout.InfiniteTimeSpan, TimeProvider.System, request.Signal);
            }
            catch (OperationCanceledException)
            {
                lock (_gate)
                {
                    _cancelled += 1;
                }
            }
        });
        transcoding.On(TranscodingProcedures.Require, (request, response) =>
        {
            lock (_gate)
            {
                _requires += 1;
            }

            // * a Needs of no field where none is set, which its server's codec cannot write
            return response.Answer(request.Payload.Needs ?? new Needs());
        });
        transcoding.On(TranscodingProcedures.GetNeeds, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        transcoding.On(TranscodingProcedures.UpdateNeeds, (request, response) =>
        {
            return response.Answer(request.Payload.Needs ?? new Needs());
        });
        transcoding.On(TranscodingProcedures.Cancels, async (request, response) =>
        {
            var until = TimeProvider.System.GetTimestamp();

            while (TimeProvider.System.GetElapsedTime(until) < TimeSpan.FromSeconds(1))
            {
                lock (_gate)
                {
                    if (_cancelled >= request.Payload.AtLeast)
                    {
                        break;
                    }
                }

                await Task.Delay(TimeSpan.FromMilliseconds(10), TimeProvider.System);
            }

            int count;

            lock (_gate)
            {
                count = _cancelled;
            }

            await response.Answer(new CancelsResponse { Count = count });
        });

        transcoding.Offer(Server);
    }

    // a failure of `fail`'s class that its list has none of, by the class's private constructor: a server
    // of another language answers one
    [UnsafeAccessor(UnsafeAccessorKind.Constructor)]
    private static extern TranscodingFailures.Fail FailOf(ushort code);
}
