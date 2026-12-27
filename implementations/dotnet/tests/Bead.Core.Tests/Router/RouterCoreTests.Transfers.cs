using System.Globalization;
using Bead.Interop;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// <see cref="RouterCore"/>'s transfers, as section 12 of the spec has them: what a client's core
/// sends and receives, which the conversations, played against a server, do not reach, and what a
/// server's core does over time, which they cannot.
/// </summary>
public sealed partial class RouterCoreTests
{
    private static async Task CheckSubscriptionResult(bool includesPattern)
    {
        var samples = includesPattern ? new[] { (37, false), (100, false), (100, true) } : [(37, false), (100, false)];

        foreach (var (length, patterned) in samples)
        {
            var server = new Peer(RouterSide.Server, Chunked with { MaximumEnvelopeBytes = 64 });
            using var core = server.Core;
            var resolver = server.Resolve();

            await server.Deliver(new Envelope { Header = RequestOf(1) with { OpensSubscription = true }, Payload = length == 37 ? ReadOnlyMemory<byte>.Empty : new byte[] { 1 } });
            var refused = await Assert.ThrowsAsync<FailureException>(() =>
            {
                return resolver.Answer(0, patterned ? PatternOf(length) : new byte[length]).WaitAsync(Patience, TestContext.Current.CancellationToken);
            });

            Assert.Equal((ushort)ProtocolCode.PayloadTooLarge, refused.Code);
            Assert.Equal("a subscription's result goes in one envelope, of 64 bytes at most", refused.Detail);
            Assert.Equal(0, server.BeforeAnswers);
            Assert.Empty(server.Sent);
            Assert.Empty(server.Reports);

            if (length == 37)
            {
                await resolver.Answer(0, new byte[36]).WaitAsync(Patience, TestContext.Current.CancellationToken);
                Assert.Equal(1, server.BeforeAnswers);
                Assert.Equal(new ResultHeader { CallId = 1 }, Assert.Single(server.Sent).Header);
                Assert.Equal(new byte[36], server.Sent[0].Payload.ToArray());
            }

            Assert.Empty(server.Reports);
        }
    }

    [Fact]
    public async Task A_subscriptions_result_stays_within_one_envelope_before_the_side_hears_of_it()
    {
        await CheckSubscriptionResult(false);
    }

    [Fact]
    public async Task Refuse_a_transfer_for_a_subscriptions_result_before_the_side_hears_of_it()
    {
        await CheckSubscriptionResult(true);
    }

    // a result of 100 bytes goes as an opening of 28, then a chunk of 48 and the last of 24
    [Fact]
    public async Task A_chunk_refused_after_the_last_one_went_fails_the_answer()
    {
        var server = new Peer(RouterSide.Server);
        using var core = server.Core;
        var resolver = server.Resolve();
        var refused = new IOException("the transport refused the chunk");
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        server.OnSend = (envelope) =>
        {
            return envelope.Header is ChunkHeader { IsLast: false } ? held.Task : Task.CompletedTask;
        };
        await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 1 } });

        var responding = resolver.Answer(0, PatternOf(100));

        await server.Settle();
        await server.Deliver(CreditOf(1, 100));
        await server.Settle();
        Assert.Equal(
            [(EnvelopeKind.Result, false), (EnvelopeKind.Chunk, false), (EnvelopeKind.Chunk, true)],
            server.Sent.Select((envelope) =>
            {
                return (envelope.Kind, envelope.Header is ChunkHeader { IsLast: true });
            }));
        held.SetException(refused);
        Assert.Same(refused, await Assert.ThrowsAsync<IOException>(() =>
        {
            return responding.WaitAsync(Patience, TestContext.Current.CancellationToken);
        }));
    }

    [Fact]
    public async Task An_opening_refused_after_the_last_chunk_went_fails_the_answer()
    {
        var server = new Peer(RouterSide.Server);
        using var core = server.Core;
        var resolver = server.Resolve();
        var refused = new IOException("the transport refused the opening");
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        server.OnSend = (envelope) =>
        {
            return envelope.Header is ResultHeader ? held.Task : Task.CompletedTask;
        };
        await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 1 } });

        var responding = resolver.Answer(0, PatternOf(100));

        await server.Settle();
        await server.Deliver(CreditOf(1, 100));
        await server.Settle();
        Assert.Equal(
            [EnvelopeKind.Result, EnvelopeKind.Chunk, EnvelopeKind.Chunk],
            server.Sent.Select((envelope) =>
            {
                return envelope.Kind;
            }));
        held.SetException(refused);
        Assert.Same(refused, await Assert.ThrowsAsync<IOException>(() =>
        {
            return responding.WaitAsync(Patience, TestContext.Current.CancellationToken);
        }));
    }

    [Fact]
    public async Task An_opening_that_goes_after_the_last_chunk_holds_the_answer_until_it_went()
    {
        var server = new Peer(RouterSide.Server);
        using var core = server.Core;
        var resolver = server.Resolve();
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        server.OnSend = (envelope) =>
        {
            return envelope.Header is ResultHeader ? held.Task : Task.CompletedTask;
        };
        await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 1 } });

        var responding = resolver.Answer(0, PatternOf(100));

        await server.Settle();
        await server.Deliver(CreditOf(1, 100));
        await server.Settle();
        Assert.Equal(
            [EnvelopeKind.Result, EnvelopeKind.Chunk, EnvelopeKind.Chunk],
            server.Sent.Select((envelope) =>
            {
                return envelope.Kind;
            }));
        Assert.False(responding.IsCompleted);
        held.SetResult();
        await responding.WaitAsync(Patience, TestContext.Current.CancellationToken);
        Assert.Empty(server.Reports);
    }
    // constants

    // limits that send a payload of more than 64 bytes as a transfer: an opening of a request
    // carries 44 bytes of it, one of a result 28 — the 20 bytes of an announcement counted — and a
    // chunk 48; a window of 128 bytes; 2 s without a chunk or a credit
    private static readonly RouterLimits Chunked = RouterLimits.Default with
    {
        ChunkBytes = 64,
        TransferInactivityTimeout = TimeSpan.FromSeconds(2),
        WindowBytes = 128,
    };

    // echo's address, of no kind, so that a peer of either side resolves it (spec 16.11)
    private static readonly Procedure Echo = InteropProcedures.Echo.Procedure with { ProcedureKind = null };

    // helpers

    // bytes that differ from one to the next, so a byte out of place shows
    private static byte[] PatternOf(int length)
    {
        return [.. Enumerable.Range(0, length).Select((index) =>
        {
            return (byte)(((index * 7) + (index >> 8)) % 251);
        })];
    }

    // the bytes of its payload an opening of `header` carries, as its sender places them under
    // `limits`, chunked by default
    private static int OpeningBytesOf(IEnvelopeHeader header, RouterLimits? limits = null)
    {
        return new RouterCore.PayloadPlacement(limits ?? Chunked).OpeningBytesOf(header);
    }

    private static Envelope CreditOf(uint callId, long creditEnd)
    {
        return new Envelope { Header = new CreditHeader { CallId = callId, CreditEnd = creditEnd } };
    }

    private static Envelope ChunkOf(uint callId, (byte[] Payload, int Offset, int Length) chunk)
    {
        return new Envelope
        {
            Header = new ChunkHeader { CallId = callId, IsLast = chunk.Offset + chunk.Length == chunk.Payload.Length, Offset = chunk.Offset },
            Payload = chunk.Payload.AsMemory(chunk.Offset, chunk.Length),
        };
    }

    private static Envelope ResultOpeningOf(uint callId, (byte[] Payload, int OpeningBytes) opening)
    {
        return new Envelope
        {
            Header = new ResultHeader { CallId = callId, Total = opening.Payload.Length },
            Payload = opening.Payload.AsMemory(0, opening.OpeningBytes),
        };
    }

    private static Envelope RequestOpeningOf(uint callId, (byte[] Payload, int OpeningBytes) opening)
    {
        return new Envelope
        {
            Header = new RequestHeader { CallId = callId, ServiceId = Echo.ServiceId, ProcedureId = Echo.ProcedureId, Total = opening.Payload.Length },
            Payload = opening.Payload.AsMemory(0, opening.OpeningBytes),
        };
    }

    // the offsets of the chunks sent, and whether each is the last
    private static List<(long Offset, bool IsLast)> ChunksOf(IEnumerable<Envelope> sent)
    {
        return [.. sent.Select((envelope) =>
        {
            return envelope.Header;
        }).OfType<ChunkHeader>().Select((chunk) =>
        {
            return (chunk.Offset, chunk.IsLast);
        })];
    }

    private static List<long> CreditsOf(IEnumerable<Envelope> sent)
    {
        return [.. sent.Select((envelope) =>
        {
            return envelope.Header;
        }).OfType<CreditHeader>().Select((credit) =>
        {
            return credit.CreditEnd;
        })];
    }

    // definition

    // spec 15.12.17; decision 0046: each envelope pauses its connection at a bound of 1, and the
    // release never waits on the peer
    [Fact]
    public async Task A_result_sent_as_a_transfer_completes_while_its_credits_come_on_a_paused_connection()
    {
        var intake = new IntakeLimits { MaximumUntakenEnvelopes = 1 };
        await using var memory = new MemoryTransportServer();
        await using var server = new Server<string>(memory, new ServerOptions { Limits = Chunked, Intake = intake });
        await using var transport = new MemoryTransportClient();
        using var client = new RouterClient(transport, new RouterClientOptions { Limits = Chunked, Intake = intake });
        var credits = new System.Collections.Concurrent.ConcurrentQueue<bool>();

        InteropHandlers.Offer(server);
        server.Router.Debug += (direction, traced) =>
        {
            if (direction == DebugDirection.Rx && traced.Header is CreditHeader)
            {
                credits.Enqueue(memory.IsPaused(traced.ConnectionHandle));
            }
        };
        await memory.Start();
        await transport.Connect(new MemoryTransportClientConnectOptions { Server = memory, CancellationToken = TestContext.Current.CancellationToken });

        // * 300 bytes and their quotes, a transfer each way
        var payload = $"\"{new string('x', 300)}\"";
        var echoed = await client.Request(
            JsonOf(payload),
            new RouterRequest(InteropProcedures.Echo.Procedure, new ResolvedRequestOptions { Timeout = TimeSpan.FromSeconds(5) })).WaitAsync(Patience, TestContext.Current.CancellationToken);

        Assert.Equal(payload, System.Text.Encoding.UTF8.GetString(echoed.Payload.Span));

        // each credit taken on a connection paused
        Assert.NotEmpty(credits);
        Assert.All(credits, Assert.True);
    }

    [Fact]
    public async Task End_a_transfer_it_sends_that_no_credit_comes_for_a_request_with_a_timeout_a_result_with_a_failure()
    {
        var client = new Peer(RouterSide.Client);
        var asked = client.Request(PatternOf(300), Timeout.InfiniteTimeSpan);

        await client.Settle();
        await client.Advance(TimeSpan.FromSeconds(2));
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return asked.WaitAsync(Patience, TestContext.Current.CancellationToken);
        });
        Assert.IsType<CancelHeader>(client.Sent[^1].Header);

        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();

        await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 1 } });

        var answered = resolver.Answer(0, PatternOf(300));

        await server.Settle();
        await server.Advance(TimeSpan.FromSeconds(2));

        var stalled = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return answered.WaitAsync(Patience, TestContext.Current.CancellationToken);
        });

        Assert.Equal((ushort)ProtocolCode.TransferStalled, stalled.Code);
        Assert.Equal((ushort)ProtocolCode.TransferStalled, server.Sent[^1].Failure!.Code);

        // the call went with it: a request on its call id is the peer's to open again
        await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 2 } });
        Assert.Equal(2, resolver.Requests.Count);
        Assert.Empty(server.Reports);
        Assert.True(asked.IsCompleted);
        Assert.True(answered.IsCompleted);
        Assert.Empty(client.Reports);
        Assert.Equal([(EnvelopeKind.Request, 1u), (EnvelopeKind.Cancel, 1u)], client.Sent.Select((sent) => { return (sent.Kind, sent.Header.CallId); }));
        Assert.Equal([(EnvelopeKind.Result, 1u), (EnvelopeKind.Failure, 1u)], server.Sent.Select((sent) => { return (sent.Kind, sent.Header.CallId); }));

        var combined = new Peer(RouterSide.Server, Chunked with { TransferInactivityTimeout = TimeSpan.FromMilliseconds(250) });
        var combinedResolver = combined.Resolve();
        await combined.Deliver(new Envelope { Header = RequestOf(1) });
        var request = combined.Request(PatternOf(200), TimeSpan.FromSeconds(1));
        var answer = combinedResolver.Answer(0, PatternOf(150));
        await combined.Settle();
        await combined.Advance(TimeSpan.FromMilliseconds(250));
        Assert.True(request.IsCompleted);
        Assert.True(answer.IsCompleted);
        await Assert.ThrowsAsync<TimeoutException>(() => { return request.WaitAsync(Patience, TestContext.Current.CancellationToken); });
        var failure = await Assert.ThrowsAsync<FailureException>(() => { return answer.WaitAsync(Patience, TestContext.Current.CancellationToken); });
        Assert.Equal((ushort)ProtocolCode.TransferStalled, failure.Code);
        Assert.Equal([(EnvelopeKind.Request, 2u), (EnvelopeKind.Result, 1u), (EnvelopeKind.Cancel, 2u), (EnvelopeKind.Failure, 1u)], combined.Sent.Select((sent) => { return (sent.Kind, sent.Header.CallId); }));
        Assert.Equal((ushort)ProtocolCode.TransferStalled, combined.Sent[^1].Failure!.Code);
        await combined.Deliver(new Envelope { Header = RequestOf(1) });
        Assert.Equal(2, combinedResolver.Requests.Count);
        Assert.Empty(combined.Reports);
    }

    [Fact]
    public async Task Find_a_transfer_it_sends_at_once_for_a_credit_that_comes_back_as_its_opening_goes_and_never_send_inside_a_send()
    {
        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();
        var payload = PatternOf(200);
        var (depth, deepest) = (0, 0);

        // a transport that credits one chunk more of what it is handed, before its send returns
        server.OnSend = (envelope) =>
        {
            depth += 1;
            deepest = Math.Max(deepest, depth);

            long? end = envelope.Header switch
            {
                ChunkHeader chunk => chunk.Offset + envelope.Payload.Length,
                RequestHeader { Total: not null } or ResultHeader { Total: not null } => envelope.Payload.Length,
                _ => null,
            };

            if (end is { } sent)
            {
                server.Core.Receive(EnvelopeCodec.WriteEnvelope(CreditOf(envelope.Header.CallId, sent + 48)), Handle);
            }

            depth -= 1;

            return Task.CompletedTask;
        };

        var asking = server.Request(payload, TimeSpan.FromSeconds(1));

        await server.Settle();
        await server.Deliver(new Envelope { Header = RequestOf(1) });
        await resolver.Answer(0, payload).WaitAsync(Patience, TestContext.Current.CancellationToken);
        await server.Deliver(ResultOf(2));
        await asking.WaitAsync(Patience, TestContext.Current.CancellationToken);

        Assert.Equal(
            [
                (EnvelopeKind.Request, 2u, 200L, 44), (EnvelopeKind.Chunk, 2u, 44L, 48), (EnvelopeKind.Chunk, 2u, 92L, 48),
                (EnvelopeKind.Chunk, 2u, 140L, 48), (EnvelopeKind.Chunk, 2u, 188L, 12),
                (EnvelopeKind.Result, 1u, 200L, 28), (EnvelopeKind.Chunk, 1u, 28L, 48), (EnvelopeKind.Chunk, 1u, 76L, 48),
                (EnvelopeKind.Chunk, 1u, 124L, 48), (EnvelopeKind.Chunk, 1u, 172L, 28),
            ],
            server.Sent.Select((envelope) =>
            {
                var at = envelope.Header switch
                {
                    ChunkHeader chunk => chunk.Offset,
                    RequestHeader request => request.Total ?? 0,
                    _ => ((ResultHeader)envelope.Header).Total ?? 0,
                };

                return (envelope.Kind, envelope.Header.CallId, at, envelope.Payload.Length);
            }));
        Assert.Equal(
            [payload, payload],
            new uint[] { 2, 1 }.Select((callId) =>
            {
                return server.Sent.Where((envelope) =>
                {
                    return envelope.Header.CallId == callId;
                }).SelectMany((envelope) =>
                {
                    return envelope.Payload.ToArray();
                }).ToArray();
            }));

        // the chunks go one after the other: a credit that comes as a chunk goes only raises the end,
        // and no chunk goes inside another; what the core receives runs on its scheduler, after the
        // send that brought it returns, where its TypeScript twin's goes inside the opening's send
        Assert.Equal(1, deepest);
        Assert.Empty(server.Reports);
    }

    // fr-CA writes 0.5 as "0,5": a refusal, and a detail that goes on the wire, read alike on every
    // machine, whatever its culture
    [Fact]
    public async Task Writes_its_milliseconds_with_a_dot_under_a_culture_that_writes_a_comma_a_refusal_and_a_failure_s_detail_alike()
    {
        var culture = CultureInfo.CurrentCulture;

        CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("fr-CA");

        try
        {
            Assert.Equal("0,5", 0.5.ToString(CultureInfo.CurrentCulture));
            Assert.StartsWith("a transfer's inactivity is a number of milliseconds from 1 to 2147483647, not 0.5", Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return (RouterLimits.Default with { TransferInactivityTimeout = TimeSpan.FromMilliseconds(0.5) }).Validate();
            }).Message, StringComparison.Ordinal);

            var server = new Peer(RouterSide.Server);
            var resolver = server.Resolve();

            await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 1 } });

            var answered = resolver.Answer(0, PatternOf(300));

            await server.Settle();
            await server.Advance(TimeSpan.FromSeconds(2));
            await Assert.ThrowsAsync<FailureException>(() =>
            {
                return answered.WaitAsync(Patience, TestContext.Current.CancellationToken);
            });
            Assert.Equal("no credit came for 2000 milliseconds", server.Sent[^1].Failure!.Detail);
        }
        finally
        {
            CultureInfo.CurrentCulture = culture;
        }
    }

    [Fact]
    public async Task End_a_transfer_nothing_comes_for_a_requests_with_a_failure_a_results_with_a_timeout()
    {
        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();
        var payload = PatternOf(300);

        await server.Deliver(RequestOpeningOf(1, (payload, 44)));
        await server.Advance(TimeSpan.FromSeconds(1.5));

        // bytes placed set its timer going again
        await server.Deliver(ChunkOf(1, (payload, 44, 48)));
        await server.Advance(TimeSpan.FromSeconds(1.5));
        Assert.DoesNotContain(server.Sent, (envelope) =>
        {
            return envelope.Header is FailureHeader;
        });
        await server.Advance(TimeSpan.FromSeconds(0.5));
        Assert.Equal((ushort)ProtocolCode.TransferStalled, server.Sent[^1].Failure!.Code);
        Assert.Empty(resolver.Requests);

        var client = new Peer(RouterSide.Client);
        var asked = client.Request(new byte[] { 1 }, Timeout.InfiniteTimeSpan);

        await client.Settle();
        await client.Deliver(ResultOpeningOf(1, (payload, 28)));
        await client.Advance(TimeSpan.FromSeconds(2));
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return asked.WaitAsync(Patience, TestContext.Current.CancellationToken);
        });
        Assert.IsType<CancelHeader>(client.Sent[^1].Header);
        Assert.Empty(server.Reports);
        Assert.Empty(client.Reports);
        Assert.True(asked.IsCompleted);
        Assert.Equal([172L], CreditsOf(server.Sent));
        Assert.Equal([(EnvelopeKind.Credit, 1u), (EnvelopeKind.Failure, 1u)], server.Sent.Select((sent) => { return (sent.Kind, sent.Header.CallId); }));
        Assert.Equal([156L], CreditsOf(client.Sent));
        Assert.Equal([(EnvelopeKind.Request, 1u), (EnvelopeKind.Credit, 1u), (EnvelopeKind.Cancel, 1u)], client.Sent.Select((sent) => { return (sent.Kind, sent.Header.CallId); }));

        var combined = new Peer(RouterSide.Server, Chunked with { TransferInactivityTimeout = TimeSpan.FromMilliseconds(250) });
        combined.Resolve();
        await combined.Deliver(RequestOpeningOf(1, (new byte[200], 44)));
        var request = combined.Request(ReadOnlyMemory<byte>.Empty, TimeSpan.FromSeconds(1));
        await combined.Settle();
        await combined.Deliver(ResultOpeningOf(2, (new byte[200], 28)));
        await combined.Advance(TimeSpan.FromMilliseconds(250));
        Assert.True(request.IsCompleted);
        await Assert.ThrowsAsync<TimeoutException>(() => { return request.WaitAsync(Patience, TestContext.Current.CancellationToken); });
        await combined.Deliver(ChunkOf(1, (new byte[200], 44, 48)));
        await combined.Deliver(ChunkOf(2, (new byte[200], 28, 48)));
        Assert.Equal(
            [(EnvelopeKind.Credit, 1u, (long?)172, (ushort?)null), (EnvelopeKind.Request, 2u, null, null), (EnvelopeKind.Credit, 2u, 156, null), (EnvelopeKind.Failure, 1u, null, (ushort)ProtocolCode.TransferStalled), (EnvelopeKind.Cancel, 2u, null, null)],
            combined.Sent.Select((sent) =>
            {
                return (sent.Kind, sent.Header.CallId, (sent.Header as CreditHeader)?.CreditEnd, sent.Failure?.Code);
            }));
        Assert.Empty(combined.Reports);
    }

    [Fact]
    public async Task Stall_no_request_whose_payload_came_whole_however_long_its_resolver_takes()
    {
        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();
        var payload = RequesterBytesOf(100);

        await server.Deliver(RequestOpeningOf(1, (payload, 44)));
        await server.Deliver(ChunkOf(1, (payload, 44, 48)));
        await server.Deliver(ChunkOf(1, (payload, 92, 8)));
        Assert.Equal(payload, Assert.Single(resolver.Requests).Payload.ToArray());
        await server.Advance(TimeSpan.FromSeconds(10));

        // once whole, the payload went on to the resolver, which answers the call: a chunk past its
        // total is reported, and ends nothing
        await server.Deliver(new Envelope { Header = new ChunkHeader { CallId = 1, IsLast = true, Offset = 100 }, Payload = new byte[] { 1 } });
        Assert.Equal((ushort)ProtocolCode.ChunkInvalid, Assert.IsType<FailureException>(Assert.Single(server.Reports)).Code);
        Assert.DoesNotContain(server.Sent, (envelope) =>
        {
            return envelope.Header is FailureHeader;
        });
        await resolver.Answer(0, new byte[] { 1 }).WaitAsync(Patience, TestContext.Current.CancellationToken);
        Assert.IsType<ResultHeader>(server.Sent[^1].Header);
        Assert.Equal(new byte[] { 1 }, server.Sent[^1].Payload.ToArray());

        var waiting = new Peer(RouterSide.Server, Chunked with { TransferInactivityTimeout = TimeSpan.FromMilliseconds(250) });
        using var waitingCore = waiting.Core;
        var waitingResolver = waiting.Resolve();
        var never = new TaskCompletionSource();
        waitingResolver.Handling = (_) => { return never.Task; };
        await waiting.Deliver(new Envelope { Header = RequestOf(1) with { Total = 60 }, Payload = RequesterBytesOf(44) });
        await waiting.Deliver(new Envelope { Header = new ChunkHeader { CallId = 1, Offset = 44, IsLast = true }, Payload = RequesterBytesOf(16) });
        await waiting.Advance(TimeSpan.FromSeconds(10));
        Assert.Equal(new CreditHeader { CallId = 1, CreditEnd = 60 }, Assert.Single(waiting.Sent).Header);
    }

    [Fact]
    public async Task Refuse_an_opening_before_any_credit_goes_each_by_its_own_failure_and_keep_nothing_of_it()
    {
        // chunks of 64 bytes, in envelopes as large as by default, for a refusal's detail to go whole
        var given = RouterLimits.Default with { ChunkBytes = 64, MaximumPayloadBytes = 1_024, WindowBytes = 128 };
        var opening = new Envelope { Header = RequestOf(1) with { Total = 128 }, Payload = new byte[44] };

        foreach (var (limits, openings, answers) in new (RouterLimits, Envelope[], (uint CallId, EnvelopeKind Kind, ProtocolCode? Code, string? Detail)[])[]
        {
            (given, [new Envelope { Header = RequestOf(3) with { Total = 0 }, Payload = new byte[] { 1 } }], [(3, EnvelopeKind.Failure, ProtocolCode.PayloadTooLarge, "a transfer declares its total, not 0")]),
            (given, [new Envelope { Header = RequestOf(3) with { Total = 1_025 }, Payload = new byte[] { 1 } }], [(3, EnvelopeKind.Failure, ProtocolCode.PayloadTooLarge, "a payload is 1024 bytes at most, not 1025")]),
            (given with { MaximumTransfers = 0 }, [new Envelope { Header = RequestOf(3) with { Total = 8 }, Payload = new byte[] { 1 } }], [(3, EnvelopeKind.Failure, ProtocolCode.PayloadTooLarge, "this peer takes no transfer")]),
            (given, [new Envelope { Header = RequestOf(3) with { Total = 4 }, Payload = new byte[4] }], [(3, EnvelopeKind.Failure, ProtocolCode.ChunkInvalid, "an opening of 4 bytes holds its whole total of 4")]),
            (
                given with { MaximumTransfers = 1 },
                [opening, new Envelope { Header = RequestOf(3) with { Total = 8 }, Payload = new byte[] { 1 } }],
                [(1, EnvelopeKind.Credit, null, null), (3, EnvelopeKind.Failure, ProtocolCode.CapacityExceeded, "the transfers a connection receives at once are 1 at most")]),
            (given, [new Envelope { Header = RequestOf(3) with { Total = 8 }, Payload = new byte[] { 1 } }], [(3, EnvelopeKind.Failure, ProtocolCode.ChunkInvalid, "an opening carries 44 bytes of its payload, not 1")]),
            (
                // a wait of 0 for the budget refuses at once an opening the budget left cannot hold
                given with { BufferedBytesBudget = 128, MaximumPayloadBytes = 128, TransferInactivityTimeout = TimeSpan.FromMilliseconds(1) },
                [opening, new Envelope { Header = RequestOf(3) with { Total = 100 }, Payload = new byte[44] }],
                [(1, EnvelopeKind.Credit, null, null), (3, EnvelopeKind.Failure, ProtocolCode.CapacityExceeded, "a total of 100 bytes waited 0 milliseconds for the budget")]),
        })
        {
            var server = new Peer(RouterSide.Server, limits);
            var resolver = server.Resolve();

            foreach (var envelope in openings)
            {
                await server.Deliver(envelope);
            }

            // no credit went: what comes after a refusal belongs to no call
            await server.Deliver(new Envelope { Header = new ChunkHeader { CallId = 3, IsLast = false, Offset = 4 }, Payload = new byte[] { 1 } });

            Assert.Equal(
                answers,
                server.Sent.Select((envelope) =>
                {
                    return (envelope.Header.CallId, envelope.Kind, (ProtocolCode?)envelope.Failure?.Code, envelope.Failure?.Detail);
                }));
            Assert.Equal((ushort)ProtocolCode.CallUnknown, CodeOf(Assert.Single(server.Reports)));
            Assert.Empty(resolver.Requests);
        }
    }

    // spec 12.3
    [Fact]
    public async Task Answer_chunk_invalid_to_an_opening_that_carries_other_than_its_sender_places_in_it()
    {
        var server = new Peer(RouterSide.Server, Chunked with { MaximumPayloadBytes = 1_024 });
        var resolver = server.Resolve();
        var payload = PatternOf(300);

        // a byte short of what its sender places, all but a byte short, then just that
        foreach (var (callId, opening) in new (uint, int)[] { (1, 43), (3, 1), (5, 44) })
        {
            await server.Deliver(RequestOpeningOf(callId, (payload, opening)));
        }

        Assert.Equal(
            [
                (1u, EnvelopeKind.Failure, (ProtocolCode?)ProtocolCode.ChunkInvalid, "an opening carries 44 bytes of its payload, not 43"),
                (3u, EnvelopeKind.Failure, ProtocolCode.ChunkInvalid, "an opening carries 44 bytes of its payload, not 1"),
                (5u, EnvelopeKind.Credit, null, null),
            ],
            server.Sent.Select((envelope) =>
            {
                return (envelope.Header.CallId, envelope.Kind, (ProtocolCode?)envelope.Failure?.Code, envelope.Failure?.Detail);
            }));
        Assert.Empty(resolver.Requests);
    }

    [Fact]
    public async Task Find_a_transfer_that_a_chunk_comes_for_at_once_as_its_first_credit_goes_out()
    {
        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();
        var payload = PatternOf(76);

        // a transport that hands a credit's answer back before its send returns: the chunk each
        // call's first credit brings
        var chunks = new Dictionary<uint, Envelope>
        {
            [1] = ChunkOf(1, (payload, 44, 32)),
            [2] = ChunkOf(2, (payload, 28, 48)),
        };

        server.OnSend = (envelope) =>
        {
            if (envelope.Header is CreditHeader credit && chunks.Remove(credit.CallId, out var chunk))
            {
                server.Core.Receive(EnvelopeCodec.WriteEnvelope(chunk), Handle);
            }

            return Task.CompletedTask;
        };

        var answering = server.Request(ReadOnlyMemory<byte>.Empty, TimeSpan.FromSeconds(1));

        await server.Settle();
        await server.Deliver(RequestOpeningOf(1, (payload, 44)));
        await server.Deliver(ResultOpeningOf(2, (payload, 28)));

        Assert.Equal(payload, (await answering.WaitAsync(Patience, TestContext.Current.CancellationToken)).Payload.ToArray());
        Assert.Equal(payload, Assert.Single(resolver.Requests).Payload.ToArray());
        Assert.Empty(server.Reports);
    }

    [Fact]
    public async Task Assemble_a_requests_payload_from_full_chunks_in_any_order_credited_half_a_window_at_least_at_a_time_then_dispatch_it()
    {
        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();
        var payload = PatternOf(300);

        Envelope Chunk((int Start, int End) range)
        {
            return ChunkOf(1, (payload, range.Start, range.End - range.Start));
        }

        await server.Deliver(RequestOpeningOf(1, (payload, 44)));

        // out of order, and again: each byte placed once; the last may come before the chunk ahead
        foreach (var range in new[] { (92, 140), (44, 92), (188, 236), (140, 188), (44, 92), (284, 300) })
        {
            await server.Deliver(Chunk(range));
        }

        Assert.Empty(resolver.Requests);
        await server.Deliver(Chunk((236, 284)));

        var dispatched = Assert.Single(resolver.Requests);

        Assert.Equal(300L, dispatched.Header.Total);
        Assert.Equal(payload, dispatched.Payload.ToArray());
        await resolver.Answer(0, new byte[] { 9 }).WaitAsync(Patience, TestContext.Current.CancellationToken);

        // once answered, a chunk under the credit granted is late, and one past it never granted
        await server.Deliver(Chunk((236, 284)));
        await server.Deliver(new Envelope { Header = new ChunkHeader { CallId = 1, IsLast = false, Offset = 290 }, Payload = new byte[48] });

        // the window past the opening; 96 more once 140 came, half a window at least; then the rest
        Assert.Equal(
            [(EnvelopeKind.Credit, 172L), (EnvelopeKind.Credit, 268L), (EnvelopeKind.Credit, 300L), (EnvelopeKind.Result, 0L)],
            server.Sent.Select((envelope) =>
            {
                return (envelope.Kind, (envelope.Header as CreditHeader)?.CreditEnd ?? 0L);
            }));
        Assert.Equal(new byte[] { 9 }, server.Sent[^1].Payload.ToArray());
        Assert.Equal((ushort)ProtocolCode.CreditExceeded, CodeOf(Assert.Single(server.Reports)));
    }

    [Fact]
    public async Task End_a_requests_transfer_its_requester_cancels_giving_the_budget_back()
    {
        // a budget two transfers share
        var server = new Peer(RouterSide.Server, Chunked with { BufferedBytesBudget = 200, MaximumPayloadBytes = 200 });

        server.Resolve();
        await server.Deliver(new Envelope { Header = RequestOf(1) with { Total = 200 }, Payload = new byte[44] });
        await server.Deliver(new Envelope { Header = new CancelHeader { CallId = 1 } });

        // under the credit granted: late
        await server.Deliver(new Envelope { Header = new ChunkHeader { CallId = 1, IsLast = false, Offset = 44 }, Payload = new byte[48] });
        await server.Deliver(new Envelope { Header = RequestOf(3) with { Total = 200 }, Payload = new byte[44] });

        Assert.Equal(
            new IEnvelopeHeader[] { new CreditHeader { CallId = 1, CreditEnd = 172 }, new CreditHeader { CallId = 3, CreditEnd = 172 } },
            server.Sent.Select((envelope) =>
            {
                return envelope.Header;
            }));
        Assert.Empty(server.Reports);
    }

    [Fact]
    public async Task End_a_requests_transfer_with_the_failure_a_chunk_breaks_and_drop_what_its_credit_let_come_after()
    {
        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();
        var payload = PatternOf(200);

        await server.Deliver(RequestOpeningOf(1, (payload, 44)));

        // the last, it says, yet it ends before the total
        await server.Deliver(new Envelope { Header = new ChunkHeader { CallId = 1, IsLast = true, Offset = 44 }, Payload = payload.AsMemory(44, 40) });

        // under the credit granted, then past it
        await server.Deliver(ChunkOf(1, (payload, 84, 48)));
        await server.Deliver(ChunkOf(1, (payload, 160, 40)));
        await server.Deliver(RequestOpeningOf(3, (payload, 44)));
        await server.Deliver(ChunkOf(3, (payload, 168, 32)));

        // a request opens the call id abandoned again, without a transfer
        await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 1 } });
        await server.Deliver(ChunkOf(1, (payload, 84, 48)));
        Assert.Equal(
            [
                "credit 1 172",
                $"failure 1 {(ushort)ProtocolCode.ChunkInvalid}",
                "credit 3 172",
                $"failure 3 {(ushort)ProtocolCode.CreditExceeded}",
            ],
            server.Sent.Select((envelope) =>
            {
                return envelope.Header switch
                {
                    CreditHeader credit => $"credit {credit.CallId} {credit.CreditEnd}",
                    _ => $"failure {envelope.Header.CallId} {envelope.Failure?.Code}",
                };
            }));
        Assert.Equal(
            [(ushort)ProtocolCode.CreditExceeded, (ushort)ProtocolCode.EnvelopeMalformed],
            server.Reports.Select((reason) =>
            {
                return ((FailureException)reason).Code;
            }));
        Assert.Contains("call 1 receives no transfer", server.Reports[1].Message, StringComparison.Ordinal);
        Assert.Equal([(1u, (long?)null)], resolver.Requests.Select((props) =>
        {
            return (props.Header.CallId, props.Header.Total);
        }));
    }

    [Fact]
    public async Task Hold_a_connections_place_for_a_transfer_until_its_call_ends_not_once_its_payload_is_whole()
    {
        var server = new Peer(RouterSide.Server, Chunked with { MaximumTransfers = 1 });
        var resolver = server.Resolve();
        var payload = RequesterBytesOf(100);

        await server.Deliver(RequestOpeningOf(1, (payload, 44)));
        await server.Deliver(ChunkOf(1, (payload, 44, 48)));
        await server.Deliver(ChunkOf(1, (payload, 92, 8)));
        await server.Deliver(RequestOpeningOf(3, (payload, 44)));
        Assert.Equal((ushort)ProtocolCode.CapacityExceeded, server.Sent[^1].Failure!.Code);
        await resolver.Answer(0, new byte[] { 1 }).WaitAsync(Patience, TestContext.Current.CancellationToken);
        await server.Deliver(RequestOpeningOf(5, (payload, 44)));
        Assert.Equal(new CreditHeader { CallId = 5, CreditEnd = 100 }, server.Sent[^1].Header);
        Assert.Equal(new IEnvelopeHeader[] { new CreditHeader { CallId = 1, CreditEnd = 100 }, new FailureHeader { CallId = 3 }, new ResultHeader { CallId = 1 }, new CreditHeader { CallId = 5, CreditEnd = 100 } }, server.Sent.Select((envelope) => { return envelope.Header; }));
        Assert.Equal(new byte[] { 1 }, server.Sent[2].Payload.ToArray());

        var small = new Peer(RouterSide.Server, Chunked with { MaximumTransfers = 1 });
        using var smallCore = small.Core;
        var smallResolver = small.Resolve();

        await small.Deliver(RequestOpeningOf(1, (payload, 44)));
        await small.Deliver(ChunkOf(1, (payload, 44, 48)));
        await small.Deliver(ChunkOf(1, (payload, 92, 8)));

        // whole and dispatched, its call not answered yet; its place refused before its opening is
        // read
        await small.Deliver(new Envelope { Header = RequestOf(3) with { Total = 8 }, Payload = new byte[] { 1 } });
        await smallResolver.Answer(0, new byte[] { 9 }).WaitAsync(Patience, TestContext.Current.CancellationToken);
        await small.Deliver(new Envelope { Header = RequestOf(5) with { Total = 60 }, Payload = payload.AsMemory(0, 44) });
        Assert.Equal(new IEnvelopeHeader[] { new CreditHeader { CallId = 1, CreditEnd = 100 }, new FailureHeader { CallId = 3 }, new ResultHeader { CallId = 1 }, new CreditHeader { CallId = 5, CreditEnd = 60 } }, small.Sent.Select((envelope) => { return envelope.Header; }));
        Assert.Equal((ushort)ProtocolCode.CapacityExceeded, small.Sent[1].Failure!.Code);
        Assert.Equal(new byte[] { 9 }, small.Sent[2].Payload.ToArray());
    }

    [Fact]
    public async Task Give_the_budget_back_once_a_payload_is_whole_and_admit_the_opening_that_waits_for_it_its_credit_setting_its_inactivity_going()
    {
        var server = new Peer(RouterSide.Server, Chunked with { BufferedBytesBudget = 200, MaximumPayloadBytes = 200, TransferInactivityTimeout = TimeSpan.FromSeconds(30) });
        using var core = server.Core;
        var resolver = server.Resolve();
        var first = RequesterBytesOf(100);

        await server.Deliver(RequestOpeningOf(1, (first, 44)));

        // past the 100 bytes left: it waits, granted nothing
        await server.Deliver(RequestOpeningOf(3, (RequesterBytesOf(150), 44)), "b");

        // within the 100 bytes left, it waits behind it all the same
        await server.Deliver(RequestOpeningOf(5, (RequesterBytesOf(60), 44)));
        await server.Advance(TimeSpan.FromSeconds(10));
        await server.Deliver(ChunkOf(1, (first, 44, 48)));
        await server.Deliver(ChunkOf(1, (first, 92, 8)));

        // whole, its call not answered yet: its budget admits the first that waits, and the 50 bytes
        // left not the second, refused once its wait passed half the inactivity allowed
        Assert.Single(resolver.Requests);
        Assert.Equal(new IEnvelopeHeader[] { new CreditHeader { CallId = 1, CreditEnd = 100 }, new CreditHeader { CallId = 3, CreditEnd = 150 } }, server.Sent.Select((envelope) => { return envelope.Header; }));
        Assert.Equal([Handle, "b"], server.SentOn);
        await server.Advance(TimeSpan.FromSeconds(5));
        Assert.Equal(
            (5u, (ushort)ProtocolCode.CapacityExceeded, "a total of 60 bytes waited 15000 milliseconds for the budget"),
            (server.Sent[^1].Header.CallId, server.Sent[^1].Failure!.Code, server.Sent[^1].Failure!.Detail));

        // its inactivity counted from the credit that admitted it, not from its opening
        await server.Advance(TimeSpan.FromMilliseconds(24_999));
        Assert.Equal(3, server.Sent.Count);
        await server.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal((3u, (ushort)ProtocolCode.TransferStalled, "b"), (server.Sent[^1].Header.CallId, server.Sent[^1].Failure!.Code, server.SentOn[^1]));

        var same = new Peer(RouterSide.Server, Chunked with { BufferedBytesBudget = 256, MaximumPayloadBytes = 256 });
        using var sameCore = same.Core;

        same.Resolve();

        var payload = RequesterBytesOf(200);

        await same.Deliver(RequestOpeningOf(1, (payload, 44)));
        await same.Deliver(RequestOpeningOf(3, (payload, 44)));
        Assert.Equal([172L], CreditsOf(same.Sent));

        foreach (var offset in new[] { 44, 92 })
        {
            await same.Deliver(ChunkOf(1, (payload, offset, 48)));
        }

        // the first is credited the rest of its window, the second nothing
        Assert.Equal([172L, 200L], CreditsOf(same.Sent));
        await same.Deliver(ChunkOf(1, (payload, 140, 48)));
        await same.Deliver(ChunkOf(1, (payload, 188, 12)));
        Assert.Equal([172L, 200L, 172L], CreditsOf(same.Sent));
        Assert.Equal(3u, same.Sent[^1].Header.CallId);
    }

    // spec 12.10
    [Fact]
    public async Task End_the_transfers_of_a_connection_that_goes_waiting_or_admitted_before_their_budget_admits_any_opening_and_send_nothing_once_disposed()
    {
        var server = new Peer(RouterSide.Server, Chunked with { BufferedBytesBudget = 256, MaximumPayloadBytes = 256 });

        server.Resolve();

        var payload = RequesterBytesOf(200);

        // the second waits for the budget the first holds: both end with their connection
        await server.Deliver(RequestOpeningOf(1, (payload, 44)));
        await server.Deliver(RequestOpeningOf(3, (payload, 44)));
        server.Core.RejectPending("the connection closed", Handle);
        await server.Settle();
        Assert.Equal([172L], CreditsOf(server.Sent));

        server.Core.Dispose();
        await server.Deliver(RequestOpeningOf(5, (payload, 44)));
        Assert.Equal([172L], CreditsOf(server.Sent));

        var cross = new Peer(RouterSide.Server, Chunked with { BufferedBytesBudget = 200, MaximumPayloadBytes = 200, MaximumEnvelopeBytes = 64 });
        cross.Resolve();

        // 'a' 3 waits, and 'b' 1 behind it: what 'a' gives back admits 'b' 1 alone, never 'a' 3,
        // which goes with its connection
        await cross.Deliver(new Envelope { Header = RequestOf(1) with { Total = 172 }, Payload = new byte[44] }, "a");
        await cross.Deliver(new Envelope { Header = RequestOf(3) with { Total = 100 }, Payload = new byte[44] }, "a");
        await cross.Deliver(new Envelope { Header = RequestOf(1) with { Total = 100 }, Payload = new byte[44] }, "b");
        cross.Core.RejectPending("gone", "a");
        await cross.Settle();

        // 'b' 3 waits, and the dispose that ends it sends nothing
        await cross.Deliver(new Envelope { Header = RequestOf(3) with { Total = 200 }, Payload = new byte[44] }, "b");
        cross.Core.Dispose();
        await cross.Settle();
        Assert.Equal(new IEnvelopeHeader[] { new CreditHeader { CallId = 1, CreditEnd = 172 }, new CreditHeader { CallId = 1, CreditEnd = 100 } }, cross.Sent.Select((envelope) => { return envelope.Header; }));

        Assert.Empty(cross.Reports);
        Assert.Equal(["a", "b"], cross.SentOn);
    }

    [Fact]
    public async Task Send_a_result_as_a_transfer_its_call_held_open_until_its_last_chunk_is_handed_off()
    {
        foreach (var total in new[] { 100, 150 })
        {
            var server = new Peer(RouterSide.Server);
            var resolver = server.Resolve();
            var payload = RequesterBytesOf(total);

            await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 1 } });

            var answered = resolver.Answer(0, payload);

            await server.Settle();
            Assert.Equal(new ResultHeader { CallId = 1, Total = total }, server.Sent[^1].Header);
            Assert.Equal(payload[..28], server.Sent[^1].Payload.ToArray());

            // its call is open still: the same call id is refused
            await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 2 } });
            Assert.Equal((ushort)ProtocolCode.EnvelopeMalformed, Assert.IsType<FailureException>(Assert.Single(server.Reports)).Code);
            await server.Deliver(CreditOf(1, total == 100 ? 76 : 80));
            Assert.Equal([(28L, false)], ChunksOf(server.Sent));
            Assert.False(answered.IsCompleted);
            await server.Deliver(CreditOf(1, total));
            await answered.WaitAsync(Patience, TestContext.Current.CancellationToken);
            Assert.Equal(total == 100 ? [(28L, false), (76L, true)] : new List<(long, bool)> { (28L, false), (76L, false), (124L, true) }, ChunksOf(server.Sent));
            Assert.Equal(payload, server.Sent.SelectMany((envelope) => { return envelope.Payload.ToArray(); }).ToArray());
            int[] sizes = total == 100 ? [44, 64, 40] : [44, 64, 64, 42];
            Assert.Equal(sizes, server.Sent.Select((envelope) => { return EnvelopeCodec.WriteEnvelope(envelope).Length; }));
            Assert.All(server.Sent, (envelope) => { Assert.True(EnvelopeCodec.WriteEnvelope(envelope).Length <= 64); });
            Assert.Equal([Handle], server.ReportedOn);

            // answered: a request on its call id is dispatched
            await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 3 } });
            Assert.Equal(2, resolver.Requests.Count);
        }
    }

    [Fact]
    public async Task Stop_a_result_the_peer_cancels_and_send_nothing_more_of_it_whatever_credit_comes()
    {
        foreach (var (total, initialCredit) in new (int Total, int? InitialCredit)[] { (100, null), (150, 80) })
        {
            var server = new Peer(RouterSide.Server, Chunked with
            {
                BufferedBytesBudget = 1_024,
                MaximumEnvelopeBytes = 64,
                MaximumPayloadBytes = 1_024,
                TransferInactivityTimeout = TimeSpan.FromSeconds(30),
            });
            using var core = server.Core;
            var resolver = server.Resolve();

            await server.Deliver(new Envelope { Header = RequestOf(1), Payload = total == 100 ? new byte[] { 1 } : ReadOnlyMemory<byte>.Empty });

            var payload = Enumerable.Range(0, total).Select((index) =>
            {
                return (byte)(((index * 7) + 3) % 256);
            }).ToArray();
            var answered = resolver.Answer(0, payload);

            await server.Settle();
            if (initialCredit is { } credit)
            {
                await server.Deliver(CreditOf(1, credit));
            }
            await server.Deliver(new Envelope { Header = new CancelHeader { CallId = 1 } });
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return answered.WaitAsync(Patience, TestContext.Current.CancellationToken);
            });
            Assert.True(answered.IsCanceled);
            Assert.True(Assert.Single(resolver.Requests).Signal.IsCancellationRequested);
            await server.Deliver(CreditOf(1, total));
            Assert.Equal(new ResultHeader { CallId = 1, Total = total }, server.Sent[0].Header);
            Assert.Equal(payload[..28], server.Sent[0].Payload.ToArray());
            if (initialCredit is null)
            {
                Assert.Single(server.Sent);
                Assert.Empty(ChunksOf(server.Sent));
            }
            else
            {
                Assert.Equal(2, server.Sent.Count);
                Assert.Equal([(28L, false)], ChunksOf(server.Sent));
                Assert.Equal(payload[28..76], server.Sent[1].Payload.ToArray());
            }
            Assert.Empty(server.Reports);
        }
    }

    [Fact]
    public async Task Keep_a_result_going_that_its_resolver_failed_behind_a_second_answer_going_nowhere_until_the_peer_cancels_it()
    {
        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();
        var broken = new InvalidOperationException("failed behind its answer");
        var answers = new List<Task>();
        var payload = PatternOf(150);

        // a resolver that answers with a transfer, answers again, then fails
        resolver.Handling = (props) =>
        {
            var target = new AnswerTarget(props.ConnectionHandle, props.Header);

            answers.Add(server.Core.Respond(RouterAnswer.OfPayload(payload), target));
            answers.Add(server.Core.Respond(RouterAnswer.OfPayload(new byte[] { 1 }), target));

            return Task.FromException(broken);
        };
        await server.Deliver(new Envelope { Header = RequestOf(1) });
        await server.Deliver(CreditOf(1, 80));
        await server.Deliver(new Envelope { Header = new CancelHeader { CallId = 1 } });
        await server.Deliver(CreditOf(1, 150));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return answers[0].WaitAsync(Patience, TestContext.Current.CancellationToken);
        });
        await answers[1].WaitAsync(Patience, TestContext.Current.CancellationToken);
        Assert.Equal(
            new IEnvelopeHeader[] { new ResultHeader { CallId = 1, Total = 150 }, new ChunkHeader { CallId = 1, IsLast = false, Offset = 28 } },
            server.Sent.Select((envelope) =>
            {
                return envelope.Header;
            }));
        Assert.Equal(payload[..76], server.Sent.SelectMany((envelope) => { return envelope.Payload.ToArray(); }).ToArray());
        Assert.Same(broken, Assert.Single(server.Reports));
        Assert.Equal([Handle], server.ReportedOn);
    }

    [Fact]
    public async Task End_a_result_whose_chunk_cannot_go_out_forgetting_its_call()
    {
        foreach (var (total, credit, message) in new[] { (150, 80L, "gone"), (100, 100L, "the transport refused the chunk") })
        {
            var server = new Peer(RouterSide.Server);
            var resolver = server.Resolve();
            var refused = new IOException(message);

            server.OnSend = (envelope) =>
            {
                return envelope.Header is ChunkHeader ? Task.FromException(refused) : Task.CompletedTask;
            };
            await server.Deliver(new Envelope { Header = RequestOf(1), Payload = total == 150 ? Array.Empty<byte>() : new byte[] { 1 } });

            var answered = resolver.Answer(0, PatternOf(total));

            await server.Settle();
            await server.Deliver(CreditOf(1, credit));
            Assert.Same(refused, await Assert.ThrowsAsync<IOException>(() =>
            {
                return answered.WaitAsync(Patience, TestContext.Current.CancellationToken);
            }));
            await server.Deliver(new Envelope { Header = RequestOf(1), Payload = total == 150 ? Array.Empty<byte>() : new byte[] { 2 } });
            Assert.Equal(2, resolver.Requests.Count);
            Assert.Empty(server.Reports);
            Assert.Equal(message, refused.Message);
        }
    }

    [Fact]
    public async Task Refuses_a_transfer_for_a_subscription_s_result_or_on_a_call_it_never_dispatched_before_the_side_hears_of_it()
    {
        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();

        await server.Deliver(new Envelope { Header = RequestOf(1) with { OpensSubscription = true }, Payload = new byte[] { 1 } });

        var subscribing = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return resolver.Answer(0, RequesterBytesOf(100)).WaitAsync(Patience, TestContext.Current.CancellationToken);
        });

        Assert.Equal((ushort)ProtocolCode.PayloadTooLarge, subscribing.Code);
        await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return server.Core.Respond(RouterAnswer.OfPayload(RequesterBytesOf(100)), new AnswerTarget(Handle, RequestOf(3)))
                .WaitAsync(Patience, TestContext.Current.CancellationToken);
        });
        Assert.Equal(0, server.BeforeAnswers);
        Assert.Empty(server.Sent);

        var boundary = new Peer(RouterSide.Server, Chunked with { MaximumEnvelopeBytes = 64 });
        using var boundaryCore = boundary.Core;
        var boundaryResolver = boundary.Resolve();
        await boundary.Deliver(new Envelope { Header = RequestOf(1) with { OpensSubscription = true } });
        var tooLarge = await Assert.ThrowsAsync<FailureException>(() => { return boundaryResolver.Answer(0, new byte[37]).WaitAsync(Patience, TestContext.Current.CancellationToken); });
        Assert.Equal((ushort)ProtocolCode.PayloadTooLarge, tooLarge.Code);
        Assert.Equal("a subscription's result goes in one envelope, of 64 bytes at most", tooLarge.Detail);
        await Assert.ThrowsAsync<ArgumentException>(() => { return boundaryCore.Respond(RouterAnswer.OfPayload(new byte[37]), new AnswerTarget(Handle, RequestOf(3))).WaitAsync(Patience, TestContext.Current.CancellationToken); });
        Assert.Equal(0, boundary.BeforeAnswers);
        Assert.Empty(boundary.Sent);
        await boundaryResolver.Answer(0, new byte[36]).WaitAsync(Patience, TestContext.Current.CancellationToken);
        Assert.Equal(1, boundary.BeforeAnswers);
        Assert.Equal(new ResultHeader { CallId = 1 }, Assert.Single(boundary.Sent).Header);
        Assert.Equal(new byte[36], boundary.Sent[0].Payload.ToArray());
    }

    [Fact]
    public async Task Announce_a_session_on_a_results_opening_which_leaves_room_for_it_within_its_envelope()
    {
        var server = new Peer(RouterSide.Server) { Session = SessionToken.FromBytes(Enumerable.Repeat((byte)1, 16).ToArray()) };
        var resolver = server.Resolve();
        var payload = RequesterBytesOf(100);

        await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 1 } });
        var answering = resolver.Answer(0, payload);
        await server.Settle();

        var opening = server.Sent[^1];

        Assert.Equal(new ResultHeader { CallId = 1, Total = 100, Credential = server.Session }, opening.Header);
        Assert.Equal(64, EnvelopeCodec.WriteEnvelope(opening).Length);
        await server.Deliver(CreditOf(1, 100));
        await answering.WaitAsync(Patience, TestContext.Current.CancellationToken);
        Assert.Equal([64, 64, 40], server.Sent.Select((envelope) => { return EnvelopeCodec.WriteEnvelope(envelope).Length; }));
    }

    // spec 12.10
    [Fact]
    public async Task Ends_the_transfers_it_sends_on_a_connection_that_goes_and_on_a_router_disposed_sending_nothing_more()
    {
        var gone = new Peer(RouterSide.Client);
        var asked = gone.Request(PatternOf(300), TimeSpan.FromSeconds(5));

        await gone.Settle();
        gone.Core.RejectPending("the connection closed", Handle);
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return asked.WaitAsync(Patience, TestContext.Current.CancellationToken);
        });
        await gone.Deliver(CreditOf(1, 300));
        Assert.Empty(ChunksOf(gone.Sent));

        var disposed = new Peer(RouterSide.Client);
        var given = disposed.Request(PatternOf(300), TimeSpan.FromSeconds(5));

        await disposed.Settle();
        disposed.Core.Dispose();
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return given.WaitAsync(Patience, TestContext.Current.CancellationToken);
        });
        await disposed.Deliver(CreditOf(1, 300));
        Assert.Single(disposed.Sent);

        var both = new Peer(RouterSide.Server, Chunked with { MaximumEnvelopeBytes = 64, MaximumPayloadBytes = 1_024, BufferedBytesBudget = 1_024 });
        using var bothCore = both.Core;
        var resolver = both.Resolve();
        var asking = bothCore.Request(RequesterBytesOf(200), new CoreRequest { ConnectionHandle = "b", Procedure = Echo, Options = new ResolvedRequestOptions { Timeout = TimeSpan.FromSeconds(1) } });
        await both.Deliver(new Envelope { Header = RequestOf(1) }, "a");
        var responding = resolver.Answer(0, RequesterBytesOf(150));
        await both.Settle();
        bothCore.RejectPending("gone", "a");
        await both.Deliver(CreditOf(1, 150), "a");
        Assert.Equal("gone", (await Assert.ThrowsAsync<DisconnectException>(() => { return responding.WaitAsync(Patience, TestContext.Current.CancellationToken); })).Message);
        Assert.False(asking.IsCompleted);
        bothCore.Dispose();
        await both.Deliver(CreditOf(2, 200), "b");
        await Assert.ThrowsAsync<DisconnectException>(() => { return asking.WaitAsync(Patience, TestContext.Current.CancellationToken); });
        Assert.Equal(new IEnvelopeHeader[] { RequestOf(2) with { Total = 200 }, new ResultHeader { CallId = 1, Total = 150 } }, both.Sent.Select((envelope) => { return envelope.Header; }));
        Assert.Equal([44, 28], both.Sent.Select((envelope) => { return envelope.Payload.Length; }));
        Assert.Equal(["b", "a"], both.SentOn);
        Assert.Empty(both.Reports);
    }

    [Fact]
    public async Task Ends_nothing_by_a_timer_that_fired_as_a_credit_set_it_going_again()
    {
        // C# and Rust only: a timer fires on the thread pool and posts its end to the core's
        // scheduler, where a credit that came first set it going again; JavaScript's one thread has
        // no such race
        var peer = new Peer(RouterSide.Client);
        var asked = peer.Request(PatternOf(300), TimeSpan.FromSeconds(5));

        await peer.Settle();

        using var gate = new ManualResetEventSlim();

        // the scheduler held, a credit comes, then the transfer's inactivity passes
        peer.Loop.Post(() =>
        {
            gate.Wait(TestContext.Current.CancellationToken);
        });
        peer.Core.Receive(EnvelopeCodec.WriteEnvelope(CreditOf(1, 172)), Handle);
        peer.Clock.Advance(TimeSpan.FromSeconds(2));
        gate.Set();
        await peer.Settle();
        Assert.False(asked.IsCompleted);
        Assert.Equal(2, ChunksOf(peer.Sent).Count);
    }

    [Fact]
    public async Task End_the_transfer_a_chunk_that_does_not_read_was_for_but_where_it_is_late_or_its_payload_whole()
    {
        static byte[] BytesOf(int length)
        {
            return Enumerable.Range(0, length).Select((index) =>
            {
                return (byte)(((index * 7) + 3) % 256);
            }).ToArray();
        }

        static (EnvelopeKind Kind, uint CallId, long Value)[] TrafficOf(Peer peer)
        {
            return [.. peer.Sent.Select((envelope) =>
            {
                var value = envelope.Header is CreditHeader credit ? credit.CreditEnd : envelope.Failure?.Code ?? 0;

                return (envelope.Header.Kind, envelope.Header.CallId, value);
            })];
        }

        var limits = Chunked with
        {
            BufferedBytesBudget = 1_024,
            MaximumEnvelopeBytes = 64,
            MaximumPayloadBytes = 1_024,
            TransferInactivityTimeout = TimeSpan.FromSeconds(30),
        };
        var simultaneous = new Peer(RouterSide.Server, limits);
        using var simultaneousCore = simultaneous.Core;
        var resolver = simultaneous.Resolve();
        var bytes = BytesOf(200);
        var asking = simultaneous.Request(ReadOnlyMemory<byte>.Empty, TimeSpan.FromSeconds(1));

        await simultaneous.Settle();
        await simultaneous.Deliver(RequestOpeningOf(1, (bytes, 44)));
        await simultaneous.Deliver(ResultOpeningOf(2, (bytes, 28)));
        await simultaneous.Deliver(RequestOpeningOf(3, (bytes[..60], 44)));
        await simultaneous.Deliver(ChunkOf(3, (bytes[..60], 44, 16)));

        foreach (var callId in new[] { 1, 1, 2, 2, 3, 5 })
        {
            await simultaneous.Deliver($"A1 14 00 04  00 00 00 0{callId}  00 00 00 00 00 00 00 00");
        }

        await simultaneous.Deliver("A1 15 00 04  00 00 00 01  00 00 00 00 00 00 00 08  01");
        await simultaneous.Deliver(new Envelope
        {
            Header = new ChunkHeader { CallId = 3, IsLast = false, Offset = 50 },
            Payload = new byte[20],
        });
        await resolver.Answer(0, new byte[] { 9 });

        var broken = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return asking.WaitAsync(Patience, TestContext.Current.CancellationToken);
        });

        Assert.Equal(((ushort)ProtocolCode.ChunkInvalid, RouterSide.Server), (broken.Code, broken.Side));
        Assert.Equal(FailureOrigin.Local, broken.Origin);
        Assert.Equal(
            [(EnvelopeKind.Request, 2u, 0L), (EnvelopeKind.Credit, 1u, 172L), (EnvelopeKind.Credit, 2u, 156L),
                (EnvelopeKind.Credit, 3u, 60L), (EnvelopeKind.Failure, 1u, (long)ProtocolCode.ChunkInvalid),
                (EnvelopeKind.Cancel, 2u, 0L), (EnvelopeKind.Result, 3u, 0L)],
            TrafficOf(simultaneous));
        Assert.Equal(new byte[] { 9 }, simultaneous.Sent[^1].Payload.ToArray());
        Assert.Equal(
            [(ushort)ProtocolCode.EnvelopeMalformed, (ushort)ProtocolCode.EnvelopeMalformed,
                (ushort)ProtocolCode.EnvelopeMalformed, (ushort)ProtocolCode.ChunkInvalid],
            simultaneous.Reports.Select(CodeOf));
        Assert.Equal([Handle, Handle, Handle, Handle], simultaneous.ReportedOn);
        var dispatched = Assert.Single(resolver.Requests);

        Assert.Equal((3u, 60L), (dispatched.Header.CallId, dispatched.Header.Total));
        Assert.Equal(bytes[..60], dispatched.Payload.ToArray());

        // an offset of 2⁵³, above the largest safe integer
        const string Unreadable = "A1 14 40 04  00 00 00 01  00 20 00 00 00 00 00 00 | 01";

        var client = new Peer(RouterSide.Client, limits);
        using var clientCore = client.Core;
        var asked = client.Request(new byte[] { 1 }, TimeSpan.FromSeconds(5));

        await client.Settle();
        await client.Deliver(ResultOpeningOf(1, (BytesOf(300), 28)));
        await client.Deliver(Unreadable);

        var invalid = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return asked.WaitAsync(Patience, TestContext.Current.CancellationToken);
        });

        Assert.Equal(((ushort)ProtocolCode.ChunkInvalid, FailureOrigin.Local), (invalid.Code, invalid.Origin));
        Assert.Equal(RouterSide.Client, invalid.Side);
        Assert.IsType<CancelHeader>(client.Sent[^1].Header);
        Assert.Equal(
            [(EnvelopeKind.Request, 1u, 0L), (EnvelopeKind.Credit, 1u, 156L), (EnvelopeKind.Cancel, 1u, 0L)],
            TrafficOf(client));

        // late, on its call id reserved; on a call id of its own it never opened, reported
        await client.Deliver(Unreadable);
        Assert.Empty(client.Reports);
        await client.Deliver("A1 14 40 04  00 00 00 05  00 20 00 00 00 00 00 00 | 01");
        Assert.Single(client.Reports);
        Assert.Equal([(ushort)ProtocolCode.EnvelopeMalformed], client.Reports.Select(CodeOf));
        Assert.Equal([Handle], client.ReportedOn);

        // on a call whose payload came whole: reported; on one abandoned: dropped; on none: reported
        var server = new Peer(RouterSide.Server, limits);
        using var serverCore = server.Core;
        var payload = BytesOf(100);

        var received = server.Resolve();
        await server.Deliver(RequestOpeningOf(1, (payload, 44)));
        await server.Deliver(ChunkOf(1, (payload, 44, 48)));
        await server.Deliver(ChunkOf(1, (payload, 92, 8)));
        await server.Deliver(Unreadable);
        Assert.Single(server.Reports);
        await server.Deliver(RequestOpeningOf(3, (payload, 44)));
        await server.Deliver(ChunkOf(3, (payload, 44, 20)));
        await server.Deliver("A1 14 40 04  00 00 00 03  00 20 00 00 00 00 00 00 | 01");
        Assert.Single(server.Reports);
        await server.Deliver("A1 14 40 04  00 00 00 05  00 20 00 00 00 00 00 00 | 01");
        Assert.Equal(2, server.Reports.Count);
        Assert.Equal([(ushort)ProtocolCode.EnvelopeMalformed, (ushort)ProtocolCode.EnvelopeMalformed], server.Reports.Select(CodeOf));
        Assert.Equal([Handle, Handle], server.ReportedOn);
        Assert.Equal(
            [(EnvelopeKind.Credit, 1u, 100L), (EnvelopeKind.Credit, 3u, 100L), (EnvelopeKind.Failure, 3u, (long)ProtocolCode.ChunkInvalid)],
            TrafficOf(server));
        Assert.Equal(1u, Assert.Single(received.Requests).Header.CallId);
        Assert.Equal(payload, received.Requests[0].Payload.ToArray());
    }

    [Fact]
    public async Task End_a_result_whose_opening_cannot_go_out_forgetting_its_call()
    {
        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();
        var refused = new IOException("the transport refused the opening");

        server.OnSend = (envelope) =>
        {
            return envelope.Header is ResultHeader { Total: not null } ? Task.FromException(refused) : Task.CompletedTask;
        };
        await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 1 } });
        Assert.Same(refused, await Assert.ThrowsAsync<IOException>(() =>
        {
            return resolver.Answer(0, PatternOf(100)).WaitAsync(Patience, TestContext.Current.CancellationToken);
        }));
        Assert.Equal(new ResultHeader { CallId = 1, Total = 100 }, Assert.Single(server.Sent).Header);
        Assert.Equal(28, server.Sent[0].Payload.Length);

        // forgotten: a request on its call id is dispatched
        await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 2 } });
        Assert.Equal(2, resolver.Requests.Count);
        Assert.Empty(server.Reports);
    }

    [Fact]
    public async Task Ends_nothing_by_a_result_s_timer_that_fired_as_a_credit_set_it_going_again()
    {
        // C# and Rust only: as the request's twin above, for a result the core sends
        var server = new Peer(RouterSide.Server);
        var resolver = server.Resolve();

        await server.Deliver(new Envelope { Header = RequestOf(1), Payload = new byte[] { 1 } });

        var answered = resolver.Answer(0, PatternOf(300));

        await server.Settle();

        using var gate = new ManualResetEventSlim();

        server.Loop.Post(() =>
        {
            gate.Wait(TestContext.Current.CancellationToken);
        });
        server.Core.Receive(EnvelopeCodec.WriteEnvelope(CreditOf(1, 76)), Handle);
        server.Clock.Advance(TimeSpan.FromSeconds(2));
        gate.Set();
        await server.Settle();
        Assert.False(answered.IsCompleted);
        Assert.Equal([(28L, false)], ChunksOf(server.Sent));
    }

    [Fact]
    public async Task Carry_a_request_its_result_and_a_command_as_transfers_their_chunks_and_credits_shuffled_and_doubled()
    {
        var link = new Shuffled();
        var (request, command) = (PatternOf(1_001), PatternOf(1_003));
        var asked = link.Client.Request(
            request,
            new CoreRequest
            {
                ConnectionHandle = Handle,
                Procedure = Echo,
                Options = new ResolvedRequestOptions { Timeout = TimeSpan.FromSeconds(5) },
            });

        await link.Run();

        var commanded = link.Server.Request(
            command,
            new CoreRequest
            {
                ConnectionHandle = Handle,
                Procedure = Shuffled.Ping,
                Options = new ResolvedRequestOptions { Timeout = TimeSpan.FromSeconds(5) },
            });

        await link.Run();

        // each side answers what it is asked with a payload of its own
        Assert.Equal(Shuffled.Result, (await asked.WaitAsync(Patience, TestContext.Current.CancellationToken)).Payload.ToArray());
        Assert.Equal(Shuffled.Answer, (await commanded.WaitAsync(Patience, TestContext.Current.CancellationToken)).Payload.ToArray());

        // each resolver called once, with every byte
        Assert.Equal(["server", "client"], link.Heard.Select((heard) =>
        {
            return heard.Side;
        }));
        Assert.Equal(request, link.Heard[0].Payload);
        Assert.Equal(command, link.Heard[1].Payload);
        Assert.All(link.Sizes, (size) =>
        {
            Assert.True(size <= 64);
        });

        // each way credited more than once, its chunks and credits doubled and taken from the end
        Assert.True(link.Credits.Client > 1 && link.Credits.Server > 1);

        // late copies of the chunks and credits are dropped in silence
        Assert.Empty(link.Reports);
    }

    [Fact]
    public async Task Refuses_the_opening_of_a_sender_whose_chunkBytes_is_larger_than_its_own_ENVELOPE_TOO_LARGE_and_that_of_one_whose_chunkBytes_is_smaller_CHUNK_INVALID_both_ends_setting_their_limits_alike()
    {
        var larger = Chunked with { ChunkBytes = 128, WindowBytes = 256 };

        foreach (var (requesterLimits, receiverLimits, chunks, refusal) in new (RouterLimits, RouterLimits, int[]?, (ProtocolCode Code, string Detail))[]
        {
            // its opening of 128 bytes past the receiver's request of 64 at most, nothing credited
            (larger, Chunked, null, (ProtocolCode.EnvelopeTooLarge, "a request is 64 bytes at most, not 128")),

            // its opening of 44 bytes short of the 108 the receiver places in one, nothing credited
            (Chunked, larger, null, (ProtocolCode.ChunkInvalid, "an opening carries 108 bytes of its payload, not 44")),

        })
        {
            var requester = new Peer(RouterSide.Client, requesterLimits);
            var receiver = new Peer(RouterSide.Server, receiverLimits);
            var resolver = receiver.Resolve();

            requester.OnSend = (envelope) =>
            {
                receiver.Core.Receive(EnvelopeCodec.WriteEnvelope(envelope), Handle);

                return Task.CompletedTask;
            };
            receiver.OnSend = (envelope) =>
            {
                requester.Core.Receive(EnvelopeCodec.WriteEnvelope(envelope), Handle);

                return Task.CompletedTask;
            };

            var asked = requester.Request(PatternOf(300), TimeSpan.FromSeconds(5));

            for (var round = 0; round < 4; round += 1)
            {
                await requester.Settle();
                await receiver.Settle();
            }

            var failed = await Assert.ThrowsAsync<FailureException>(() =>
            {
                return asked.WaitAsync(Patience, TestContext.Current.CancellationToken);
            });

            Assert.Equal(
                ((ushort)refusal.Code, refusal.Detail, FailureOrigin.Peer),
                (failed.Code, failed.Detail, failed.Origin));

            // the opening refused; or taken and credited, then the first chunk refused
            Assert.Equal(
                [(EnvelopeKind.Request, requesterLimits.ChunkBytes), .. (chunks ?? []).Select((bytes) =>
                {
                    return (EnvelopeKind.Chunk, 16 + bytes);
                })],
                requester.Sent.Select((envelope) =>
                {
                    return (envelope.Kind, EnvelopeCodec.WriteEnvelope(envelope).Length);
                }));
            Assert.Equal(
                chunks is null ? [EnvelopeKind.Failure] : [EnvelopeKind.Credit, EnvelopeKind.Failure],
                receiver.Sent.Select((envelope) =>
                {
                    return envelope.Kind;
                }));
            Assert.Empty(resolver.Requests);
        }
    }

    [Fact]
    public async Task Ends_ENVELOPE_TOO_LARGE_the_call_of_a_server_whose_chunkBytes_is_larger_than_its_own_its_result_whole_or_an_opening_and_cancels_it_both_ends_setting_their_limits_alike()
    {
        var client = new Peer(RouterSide.Client, Chunked);
        var server = new Peer(RouterSide.Server, Chunked with { ChunkBytes = 128, WindowBytes = 256 });
        var resolver = server.Resolve();

        client.OnSend = (envelope) =>
        {
            server.Core.Receive(EnvelopeCodec.WriteEnvelope(envelope), Handle);

            return Task.CompletedTask;
        };
        server.OnSend = (envelope) =>
        {
            client.Core.Receive(EnvelopeCodec.WriteEnvelope(envelope), Handle);

            return Task.CompletedTask;
        };

        // a whole result of 108 bytes, then, on a second call, the opening of a result's transfer, 108
        // bytes too
        for (var call = 0; call < 2; call += 1)
        {
            var asked = client.Request(ReadOnlyMemory<byte>.Empty, TimeSpan.FromSeconds(5));

            await client.Settle();
            await server.Settle();
            _ = resolver.Answer(call, PatternOf(call == 0 ? 100 : 300));

            for (var round = 0; round < 4; round += 1)
            {
                await server.Settle();
                await client.Settle();
            }

            var failed = await Assert.ThrowsAsync<FailureException>(() =>
            {
                return asked.WaitAsync(Patience, TestContext.Current.CancellationToken);
            });

            // the client's own refusal, as it ends any answer that does not read
            Assert.Equal(
                ((ushort)ProtocolCode.EnvelopeTooLarge, "a result is 64 bytes at most, not 108", FailureOrigin.Local),
                (failed.Code, failed.Detail, failed.Origin));
        }

        // each result to the client, whole then an opening, then its cancel to the server, and no credit
        Assert.Equal(
            [(EnvelopeKind.Result, false, 108), (EnvelopeKind.Result, true, 108)],
            server.Sent.Select((envelope) =>
            {
                return (envelope.Kind, envelope.Header is ResultHeader { Total: not null }, EnvelopeCodec.WriteEnvelope(envelope).Length);
            }));
        Assert.Equal(
            [EnvelopeKind.Request, EnvelopeKind.Cancel, EnvelopeKind.Request, EnvelopeKind.Cancel],
            client.Sent.Select((envelope) =>
            {
                return envelope.Kind;
            }));
    }

    // a resolver of one procedure, the interop service's echo, or the handler of a destination, that
    // keeps each request it is given for the test to answer; what it admits, and what handling a
    // request does, are the test's to say
    private sealed class Held(RouterCore core) : IRequestResolver, IDestinationHandler
    {
        public Procedure Procedure { get; init; } = Echo;

        public int? MaximumPayloadBytes { get; init; }

        // whether, as a destination's handler, it forwards a JWT and an ELSEWHERE without resolving
        // them, as a relay that does not verify
        public bool ForwardsCredentials { get; init; }

        public List<RequestResolverProps> Requests { get; } = [];

        // the requests asked their admission
        public int Admitted { get; private set; }

        public Func<AdmissionRequest, Failure?>? Admission { get; set; }

        public Func<RequestResolverProps, Task>? Handling { get; set; }

        public Failure? Admit(AdmissionRequest request)
        {
            Admitted += 1;

            return Admission?.Invoke(request);
        }

        public Task Handle(RequestResolverProps props)
        {
            Requests.Add(props);

            return Handling?.Invoke(props) ?? Task.CompletedTask;
        }

        public Task Answer(int index, ReadOnlyMemory<byte> payload)
        {
            var props = Requests[index];

            return core.Respond(RouterAnswer.OfPayload(payload), new AnswerTarget(props.ConnectionHandle, props.Header));
        }

        public Task Fail(int index, Failure failure)
        {
            var props = Requests[index];

            return core.Respond(RouterAnswer.OfFailure(failure), new AnswerTarget(props.ConnectionHandle, props.Header));
        }
    }

    // a core of either side whose peer is the test: what it sends is read back, in order, and what it
    // reports kept; what the peer sends it goes through Deliver, and the clock moves through Advance
    private sealed class Peer : IRouterCorePort
    {
        public Peer(RouterSide side, RouterLimits? limits = null, uint? lastCallId = null)
            : this(side, new PeerOptions { Limits = limits, LastCallId = lastCallId })
        {
        }

        // as the test says, its resolvers on a scheduler of the test's when it gives one
        public Peer(RouterSide side, PeerOptions options)
        {
            Side = side;
            Core = new RouterCore(
                this,
                new RouterCoreOptions
                {
                    LastCallId = options.LastCallId,
                    Limits = options.Limits ?? Chunked,
                    ResolverScheduler = options.Resolvers ?? Loop,
                    Scheduler = Loop,
                    Clock = Clock,
                });
        }

        public RouterSide Side { get; }

        public FakeTimeProvider Clock { get; } = new();

        public SerialScheduler Loop { get; } = new();

        public RouterCore Core { get; }

        public List<Envelope> Sent { get; } = [];

        public List<string> SentOn { get; } = [];

        public List<(uint CallId, string ConnectionHandle)> AnswersReceived { get; } = [];

        public List<Exception> Reports { get; } = [];

        // the connection each report came with, in order
        public List<string?> ReportedOn { get; } = [];

        public Action<Exception, string?>? OnReport { get; set; }

        public List<RouterActivity> Activities { get; } = [];

        public int BeforeAnswers { get; private set; }

        public Func<AnswerInfo, Action?>? OnBeforeAnswer { get; set; }

        // what an answer that did not go out undid
        public int Undone { get; private set; }

        public List<(DebugDirection Direction, TracedEnvelope Envelope)> Traces { get; } = [];

        // the call ids the side holds otherwise: a subscription's
        public HashSet<uint> InUse { get; } = [];

        // the handler of a request that names a destination, when the test gives one, as a relay's
        public Func<RequestHeader, IDestinationHandler?>? Destination { get; set; }

        public bool IsTwoWayConnection { get; set; } = true;

        // whether each connection carries both ways, when the test says it by connection
        public Func<string, bool>? TwoWayOf { get; set; }

        // what a call waits for past its admission, when the test says it: a connection's events
        public Func<string, Task?>? EventsTold { get; set; }

        public int TwoWayAsked { get; private set; }

        // the connections asked whether they carry both ways, in order
        public List<string> TwoWayAskedOn { get; } = [];

        // whether the side takes notifications, and sends them, paced by the credits it is given
        public bool TakesNotifications { get; set; }

        public bool SendsNotifications { get; set; }

        // what the side was offered: each notification, each credit of notifications, each cancel
        public List<(NotificationHeader Header, string ConnectionHandle, byte[] Payload)> Notifications { get; } = [];

        public List<(CreditHeader Header, string ConnectionHandle)> SubscriptionCredits { get; } = [];

        public List<(uint CallId, string ConnectionHandle)> Cancels { get; } = [];

        // the connections the side was asked to close, each with how many envelopes it had sent then
        public List<(string ConnectionHandle, int Sent)> Closed { get; } = [];

        // what its transport does as it is asked to close a connection, when the test says it otherwise
        public Func<string, Task>? OnClose { get; set; }

        // whether its transport carries a credential beside an envelope, and is secure: in process
        public bool IsCarrying { get; set; } = true;

        public bool IsSecureConnection { get; set; } = true;

        // what its transport was handed beside each envelope, in order
        public List<string?> Carried { get; } = [];

        // what the transport does as it is handed an envelope, before its send settles
        public Func<Envelope, Task>? OnSend { get; set; }

        public SessionToken? Session { get; set; }

        // the session of a connection, when the test says it otherwise
        public Func<string, SessionToken?>? TokenOf { get; set; }

        // the credential schemes the side takes, when the test says it takes more than OPAQUE
        public IReadOnlyList<CredentialScheme>? Schemes { get; set; }

        // how a request's credential resolves, when the test says it otherwise: each one asked is kept
        public Func<SessionRequest, CancellationToken, ValueTask<CallSession?>>? Resolution { get; set; }

        public List<(SessionRequest Request, CancellationToken Signal)> Resolved { get; } = [];

        public IReadOnlyList<CredentialScheme> CredentialSchemes
        {
            get
            {
                return Schemes ?? [CredentialScheme.Opaque];
            }
        }

        // whether the side takes a failure no call waits on
        public Func<Envelope, bool>? Unpaired { get; set; }

        public void Activity(RouterActivity activity, string connectionHandle)
        {
            Activities.Add(activity);
        }

        public Action? BeforeAnswer(AnswerInfo answer)
        {
            BeforeAnswers += 1;
            var undo = OnBeforeAnswer?.Invoke(answer);

            return () =>
            {
                Undone += 1;
                undo?.Invoke();
            };
        }

        public bool IsCallIdInUse(uint callId, string connectionHandle)
        {
            return InUse.Contains(callId);
        }

        public IDestinationHandler? HandlerOfDestination(RequestHeader header)
        {
            return Destination?.Invoke(header);
        }

        public bool IsTwoWay(string connectionHandle)
        {
            TwoWayAsked += 1;
            TwoWayAskedOn.Add(connectionHandle);

            return TwoWayOf?.Invoke(connectionHandle) ?? IsTwoWayConnection;
        }

        public Task? EventsToldOf(string connectionHandle, int most)
        {
            return EventsTold?.Invoke(connectionHandle);
        }

        public void OnNotification(NotificationHeader header, (string ConnectionHandle, ReadOnlyMemory<byte> Payload) notification)
        {
            Notifications.Add((header, notification.ConnectionHandle, notification.Payload.ToArray()));
        }

        public void OnSubscriptionCredit(CreditHeader header, string connectionHandle)
        {
            SubscriptionCredits.Add((header, connectionHandle));
        }

        public void OnCancel(uint callId, string connectionHandle)
        {
            Cancels.Add((callId, connectionHandle));
        }

        public Task Close(string connectionHandle)
        {
            Closed.Add((connectionHandle, Sent.Count));

            return OnClose?.Invoke(connectionHandle) ?? Task.CompletedTask;
        }

        public bool OnUnpairedFailure(Envelope envelope, string connectionHandle)
        {
            return Unpaired?.Invoke(envelope) ?? false;
        }

        public void OnAnswerReceived(IEnvelopeHeader header, string connectionHandle)
        {
            AnswersReceived.Add((header.CallId, connectionHandle));
        }

        public SessionToken? SessionTokenOf(string connectionHandle)
        {
            return TokenOf is null ? Session : TokenOf(connectionHandle);
        }

        public ValueTask<CallSession?> SessionOf(SessionRequest request, CancellationToken signal)
        {
            Resolved.Add((request, signal));

            return Resolution?.Invoke(request, signal)
                ?? ValueTask.FromResult(CallSession.ConnectionSessionOf(request.Header.Credential, (SessionTokenOf(request.ConnectionHandle), null)));
        }

        // it hears every envelope, so the core traces each
        public bool IsTracing
        {
            get
            {
                return true;
            }
        }

        public void Trace(DebugDirection direction, TracedEnvelope envelope)
        {
            Traces.Add((direction, envelope));
        }

        public void Report(Exception reason, string? connectionHandle)
        {
            Reports.Add(reason);
            ReportedOn.Add(connectionHandle);
            OnReport?.Invoke(reason, connectionHandle);
        }

        public bool Carries(string credential, string connectionHandle)
        {
            return IsCarrying;
        }

        public bool IsSecure(string connectionHandle)
        {
            return IsSecureConnection;
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            Carried.Add(message.Credential);
            SentOn.Add(connectionHandle);

            var envelope = EnvelopeCodec.ReadEnvelope(
                message.Bytes.Span,
                new EnvelopeReadOptions { Side = CallIds.PeerOf(Side), MaximumEnvelopeBytes = int.MaxValue })!;

            Sent.Add(envelope);

            return OnSend?.Invoke(envelope) ?? Task.CompletedTask;
        }

        // the first resolver of echo the test registered through Resolve
        public Held? Resolver { get; private set; }

        public Held Resolve(int? maximumPayloadBytes = null)
        {
            var resolver = new Held(Core) { MaximumPayloadBytes = maximumPayloadBytes };

            Core.RegisterResolver(resolver);
            Resolver ??= resolver;

            return resolver;
        }

        // opens a call as its peer does, a request of echo on `callId` held by the resolver of echo,
        // registered here when the test registered none, and gives where its answer goes: the very
        // header its request was dispatched with, which alone answers it
        public async Task<AnswerTarget> Open(uint callId, string connectionHandle = Handle)
        {
            var resolver = Resolver ?? Resolve();

            await Deliver(new Envelope { Header = RequestOf(callId) }, connectionHandle);

            var props = resolver.Requests.Last((request) =>
            {
                return request.Header.CallId == callId && request.ConnectionHandle == connectionHandle;
            });

            return new AnswerTarget(props.ConnectionHandle, props.Header);
        }


        public Task<RouterResult> Request(ReadOnlyMemory<byte> payload, (TimeSpan Timeout, CancellationToken Token) options)
        {
            return Core.Request(
                payload,
                new CoreRequest
                {
                    ConnectionHandle = Handle,
                    Procedure = Echo,
                    Options = new ResolvedRequestOptions { Timeout = options.Timeout, CancellationToken = options.Token },
                });
        }

        public Task<RouterResult> Request(ReadOnlyMemory<byte> payload, TimeSpan timeout)
        {
            return Request(payload, (timeout, CancellationToken.None));
        }

        // the call id a request went out on
        public async Task<uint> CallIdOf(Task<RouterResult> asked)
        {
            await Settle();

            return Sent.Last((envelope) =>
            {
                return envelope.Header is RequestHeader;
            }).Header.CallId;
        }

        public async Task Deliver(Envelope envelope, string connectionHandle = Handle)
        {
            Core.Receive(EnvelopeCodec.WriteEnvelope(envelope), connectionHandle);
            await Settle();
        }

        // bytes as the vectors write them, which need not read
        public async Task Deliver(string hexadecimal, string connectionHandle = Handle)
        {
            Core.Receive(Vectors.FromHexadecimal(hexadecimal), connectionHandle);
            await Settle();
        }

        public async Task Advance(TimeSpan by)
        {
            Clock.Advance(by);
            await Settle();
        }

        public async Task Settle()
        {
            for (var round = 0; round < 3; round += 1)
            {
                await Loop.WhenIdle();
            }
        }
    }

    // how a peer is built: its limits, its last call id, and the scheduler its resolvers run on, its
    // loop when none
    private sealed record PeerOptions
    {
        public RouterLimits? Limits { get; init; }

        public uint? LastCallId { get; init; }

        public TaskScheduler? Resolvers { get; init; }
    }

    // a scheduler the test drives: what is queued on it runs only as the test runs it, never inline
    private sealed class DrivenScheduler : TaskScheduler
    {
        private readonly System.Collections.Concurrent.ConcurrentQueue<Task> _queued = new();

        // runs what was queued, and what that queued behind it
        public void RunAll()
        {
            while (_queued.TryDequeue(out var task))
            {
                _ = TryExecuteTask(task);
            }
        }

        protected override void QueueTask(Task task)
        {
            _queued.Enqueue(task);
        }

        protected override bool TryExecuteTaskInline(Task task, bool taskWasPreviouslyQueued)
        {
            return false;
        }

        protected override IEnumerable<Task> GetScheduledTasks()
        {
            return [.. _queued];
        }
    }

    // a client's core and a server's, each sending into a queue the test drains: every chunk and
    // credit doubled, and what is queued taken from its end, out of order; the server answers echo,
    // the client ping, each with a payload of its own
    private sealed class Shuffled
    {
        private readonly List<(RouterCore To, byte[] Bytes)> _queue = [];
        private readonly SerialScheduler _loop = new();

        public Shuffled()
        {
            Client = new RouterCore(new Side(this, RouterSide.Client), new RouterCoreOptions { Limits = Chunked, ResolverScheduler = _loop, Scheduler = _loop });
            Server = new RouterCore(new Side(this, RouterSide.Server), new RouterCoreOptions { Limits = Chunked, ResolverScheduler = _loop, Scheduler = _loop });
            Server.RegisterResolver(new Replying(this, (Server, Echo, Result)));
            Client.RegisterResolver(new Replying(this, (Client, Ping, Answer)));
        }

        // a procedure of the client's, which the server calls: a command
        public static Procedure Ping { get; } = Echo with { ProcedureId = 2, ProcedureName = "ping" };

        // what the server answers, and what the client answers: one envelope, so the command's call
        // ends as soon as it is answered, with copies of its chunks still on their way
        public static byte[] Result { get; } = PatternOf(1_002);

        public static byte[] Answer { get; } = PatternOf(36);

        public RouterCore Client { get; }

        public RouterCore Server { get; }

        public List<Exception> Reports { get; } = [];

        // what each side's resolver was handed, in order
        public List<(string Side, byte[] Payload)> Heard { get; } = [];

        // the bytes of each envelope sent, and the credits each side sent
        public List<int> Sizes { get; } = [];

        public (int Client, int Server) Credits { get; private set; }

        // delivers what is queued, last first, until nothing more comes
        public async Task Run()
        {
            await _loop.WhenIdle();

            while (_queue.Count > 0)
            {
                var (to, bytes) = _queue[^1];

                _queue.RemoveAt(_queue.Count - 1);
                to.Receive(bytes, Handle);
                await _loop.WhenIdle();
            }
        }

        private void Queue(RouterSide from, ReadOnlyMemory<byte> bytes)
        {
            var to = from == RouterSide.Client ? Server : Client;
            var kind = (EnvelopeKind)bytes.Span[1];

            Sizes.Add(bytes.Length);
            _queue.Add((to, bytes.ToArray()));

            if (kind is EnvelopeKind.Credit)
            {
                Credits = from == RouterSide.Client ? (Credits.Client + 1, Credits.Server) : (Credits.Client, Credits.Server + 1);
            }

            if (kind is EnvelopeKind.Chunk or EnvelopeKind.Credit)
            {
                _queue.Insert(0, (to, bytes.ToArray()));
            }
        }

        private sealed class Side(Shuffled link, RouterSide side) : IRouterCorePort
        {
            RouterSide IRouterCorePort.Side
            {
                get
                {
                    return side;
                }
            }

            public void Report(Exception reason, string? connectionHandle)
            {
                link.Reports.Add(reason);
            }

            public Task Send(TransportMessage message, string connectionHandle)
            {
                link.Queue(side, message.Bytes);

                return Task.CompletedTask;
            }
        }

        // a procedure answered by its core itself, with its own payload, what it was handed kept
        private sealed class Replying(Shuffled link, (RouterCore Core, Procedure Procedure, byte[] Answer) replying) : IRequestResolver
        {
            public Procedure Procedure
            {
                get
                {
                    return replying.Procedure;
                }
            }

            public int? MaximumPayloadBytes
            {
                get
                {
                    return null;
                }
            }

            public Failure? Admit(AdmissionRequest request)
            {
                return null;
            }

            public Task Handle(RequestResolverProps props)
            {
                link.Heard.Add((replying.Core == link.Server ? "server" : "client", props.Payload.ToArray()));
                _ = replying.Core.Respond(RouterAnswer.OfPayload(replying.Answer), new AnswerTarget(props.ConnectionHandle, props.Header));

                return Task.CompletedTask;
            }
        }
    }

    private static RequestHeader RequestOf(uint callId)
    {
        return new RequestHeader { CallId = callId, ServiceId = Echo.ServiceId, ProcedureId = Echo.ProcedureId };
    }
}
