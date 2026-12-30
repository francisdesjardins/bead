using System.Buffers;
using System.IO.Pipelines;
using Microsoft.AspNetCore.Http;

namespace Bead.Transport.Http;

public sealed partial class HttpTransportServer
{
    // an exchange of one envelope: its body read under its limits, its prefix checked, then handed on
    // and its answer written; what the server holds, its connection among it, is the port's, under the
    // server's lock
    private sealed class HttpRequestExchange<TConnection>
    {
        private const int ReadBytes = 65_536;

        private readonly Port _port;
        private readonly Bounds _bounds;
        private readonly int _maximumBodyBytes;

        // the exchanges of one server, through its port, each body read within its bounds
        internal HttpRequestExchange(Port port, Bounds bounds)
        {
            _port = port;
            _bounds = bounds;
            _maximumBodyBytes = bounds.MaximumBodyBytes;
        }

        // what bounds an exchange's body as it comes, and its answer as it goes (spec 15.12), the
        // server's clock its body's rate is held on, and the platform's its answer's pace is
        internal sealed record Bounds
        {
            internal required int MaximumBodyBytes { get; init; }

            internal required int MinimumBodyBytesPerSecond { get; init; }

            internal required TimeSpan BodyGracePeriod { get; init; }

            internal required int MinimumSendBytesPerSecond { get; init; }

            internal required TimeSpan SendGracePeriod { get; init; }

            internal required TimeProvider Clock { get; init; }

            internal required TimeProvider Platform { get; init; }
        }

        // what the first 8 bytes say: a request waits under its call id from now on; or how the
        // exchange is refused
        internal delegate End? ClassifyCallback(ReadOnlySpan<byte> head, (TConnection Connection, Waiting Waiting) call);

        // what an exchange needs of its server, for the connection it is on: its bounds, its
        // exchange's state, how a prefix is judged, and where the request and its answer go
        internal sealed record Port
        {
            internal required Func<TConnection, PipeReader, Waiting?> BeginExchange { get; init; }

            internal required Action<TConnection> EndExchange { get; init; }

            internal required Func<int, bool> ChargeBody { get; init; }

            internal required Action<long> ReleaseBody { get; init; }

            internal required ClassifyCallback Classify { get; init; }

            internal required Func<(TConnection Connection, Waiting Waiting), (bool IsGone, bool IsEnded)> FinishBody { get; init; }

            internal required Func<TConnection, Task> Handing { get; init; }

            internal required Func<(TConnection Connection, Waiting Waiting, TransportMessage Message), Task<HandOff>> HandOn { get; init; }

            internal required Action<(TConnection Connection, Waiting Waiting, uint CallId)> WaitAfterHandOff { get; init; }

            internal required Func<HttpContext, End, Task> Finish { get; init; }

            internal required Action<(TConnection Connection, Waiting Waiting)> EndEarly { get; init; }

            internal required Action<(TConnection Connection, Waiting Waiting)> Lose { get; init; }

            internal required Action<(TConnection Connection, uint CallId)> Cancel { get; init; }

            internal required Func<HttpContext, string?> AddressOf { get; init; }

            internal required Action<(TConnection Connection, string Why)> Drop { get; init; }

            internal required Func<TConnection, Writing> WritingOf { get; init; }

            internal required Func<Func<CancellationToken, Task>?> Answering { get; init; }
        }

        // one envelope: read into one buffer, its prefix checked from its first 8 bytes, then handed on;
        // a request waits for its answer
        internal async Task Receive(HttpContext context, TConnection connection)
        {
            // * its body's rate is held from its head's reading, on the server's clock
            var headAt = _bounds.Clock.GetTimestamp();

            // ! a field that is no list is not combined (RFC 9110 §5.3): two are refused before either
            // could be taken for the other
            if (context.Request.Headers.Authorization.Count > 1)
            {
                await _port.Finish(context, Malformed);

                return;
            }

            if (context.Request.ContentLength > _maximumBodyBytes)
            {
                await _port.Finish(context, new End(StatusCodes.Status413PayloadTooLarge, HttpRefusals.TooLarge));

                return;
            }

            var waiting = _port.BeginExchange(connection, context.Request.BodyReader);

            if (waiting is null)
            {
                await _port.Finish(context, BusyExchanges);

                return;
            }

            // closed before the transport ended it: lost, as a dropped socket's frames are
            using var lost = context.RequestAborted.Register(() =>
            {
                _port.Lose((connection, waiting));
            });

            try
            {
                var (envelope, end) = await BodyOf(context, (connection, waiting, headAt));

                // ! a body read whole stays charged until handed on, as a slow body holds it; any
                // other gives its charge back at once
                if (envelope is null)
                {
                    Release(waiting);
                }

                // handed on; or ended as it came — answered, by an answer no request handed on was owed,
                // or its connection closed — and so never handed on
                if (end is null)
                {
                    // its body still coming, which is not read on: its socket closes behind its end
                    if (waiting.Reading is not null)
                    {
                        HttpServerFields.CloseBehind(context);
                    }

                    end = envelope is { } whole ? await Hand(context, (connection, waiting, whole)) : await Reply(context, (connection, waiting));
                }

                if (end is not null)
                {
                    _port.EndEarly((connection, waiting));

                    // told its connection is gone, and nothing more: what it read whole keeps its socket
                    await (end == Unknown ? HttpServerFields.EndWith(context, end) : _port.Finish(context, end));
                }
            }
            catch (Microsoft.AspNetCore.Http.BadHttpRequestException reason)
            {
                // ! Kestrel failed its body's read, a framing it cannot read: answered the failure's
                // status as HTTP answers it, never the 200 Kestrel writes of an exchange left
                // unanswered, which would say the server had the envelope (spec 15.7); lost, its
                // connection with it
                _port.Lose((connection, waiting));
                await RefuseAsHttp(context, reason.StatusCode);
            }
            catch (IOException reason) when (reason.InnerException is OverflowException)
            {
                // ! a chunk size past what Kestrel holds, an int's, fails its body's read as a size
                // it overflows: answered 400 as HTTP refuses it (RFC 9112 §7.1), never the 200 Kestrel
                // writes of an exchange left unanswered (spec 15.7); lost, its connection with it
                _port.Lose((connection, waiting));
                await RefuseAsHttp(context, StatusCodes.Status400BadRequest);
            }
            catch (Exception reason) when (reason is IOException or OperationCanceledException)
            {
                // the client went: lost, as its abort says — which may have resumed this exchange, and
                // ended its registration, before that one ran
                _port.Lose((connection, waiting));
            }
            finally
            {
                Release(waiting);
                waiting.Written.TrySetException(new IOException("the exchange closed before its answer went out"));

                _port.EndExchange(connection);
            }
        }

        // what an exchange's body holds of the server's budget, given back once: as it is handed on,
        // or as its exchange ends without
        private void Release(Waiting waiting)
        {
            var charged = waiting.TakeCharge();

            if (charged != 0)
            {
                _port.ReleaseBody(charged);
            }
        }

        // HTTP's own refusal of a request it could not read, written while its client may still read it
        private static async Task RefuseAsHttp(HttpContext context, int status)
        {
            try
            {
                await HttpServerFields.RefuseAsHttp(context, status);
            }
            catch (Exception reason) when (reason is IOException or OperationCanceledException)
            {
                // the client went first: nothing to write it to
            }
        }

        // the body, read whole and counted against the limit and the budget as it comes; or how its
        // exchange ends early, no more of it read
        private async Task<((byte[] Bytes, uint CallId, EnvelopeKind Kind)? Envelope, End? End)> BodyOf(HttpContext context, (TConnection Connection, Waiting Waiting, long HeadAt) call)
        {
            var (connection, waiting, headAt) = call;
            var declared = context.Request.ContentLength;

            if (declared == 0)
            {
                // ! a request that declares no body is sent no 100 (spec 15.12). Kestrel sends
                // one as an HTTP/2 read waits on an open stream while its fields hold Expect
                context.Request.Headers.Remove("Expect");
            }

            var body = new byte[(int)Math.Min(declared ?? ReadBytes, ReadBytes)];
            var reader = context.Request.BodyReader;
            var length = 0;
            long charged = 0;
            var isClassified = false;

            // * a body held to its rate once its grace passed, on the server's clock (spec 15.12):
            // due at its head's reading plus the longer of the grace and what it brought at the rate,
            // armed as a read waits on what has not come, armed again at each piece it brings; due, its
            // read is ended, its reader kept for what still comes, and it is refused. A body that comes
            // with its head arms nothing
            var isTooSlow = false;
            ITimer? rate = null;

            try
            {
                while (true)
                {
                    var coming = reader.ReadAsync(context.RequestAborted);

                    if (!coming.IsCompleted && rate is null)
                    {
                        rate = _bounds.Clock.CreateTimer(
                            (_) =>
                            {
                                Volatile.Write(ref isTooSlow, true);
                                reader.CancelPendingRead();
                            },
                            null,
                            DueOf((charged, headAt)),
                            Timeout.InfiniteTimeSpan);
                    }

                    ReadResult result;

                    try
                    {
                        result = await coming;
                    }
                    catch (InvalidOperationException reason)
                    {
                        // ! Kestrel throws so on a trailer it cannot decode, one that holds a NUL say:
                        // HTTP's own refusal, never the 500 of a failure of Bead's
                        throw new Microsoft.AspNetCore.Http.BadHttpRequestException(reason.Message, StatusCodes.Status400BadRequest, reason);
                    }

                    var pieces = result.Buffer;

                    // ! its read ended before its body: what it brought stays its reader's, which the
                    // socket's close reads on from (RFC 9112 §9.6)
                    if (result.IsCanceled)
                    {
                        reader.AdvanceTo(pieces.Start);

                        // too slow; or, as it waited under its call id, its body still coming, its
                        // connection closed or its answer came, which its client learns at once
                        return (null, Volatile.Read(ref isTooSlow) ? TooSlow : null);
                    }

                    var count = (int)pieces.Length;

                    if (count == 0 && result.IsCompleted)
                    {
                        reader.AdvanceTo(pieces.End);

                        break;
                    }

                    var isOverBudget = _port.ChargeBody(count);
                    charged += count;

                    // past the limit, it is refused, and then no more of it is read
                    if (charged > _maximumBodyBytes)
                    {
                        reader.AdvanceTo(pieces.End);

                        return (null, new End(StatusCodes.Status413PayloadTooLarge, HttpRefusals.TooLarge));
                    }

                    if (isOverBudget)
                    {
                        reader.AdvanceTo(pieces.End);

                        return (null, Busy);
                    }

                    rate?.Change(DueOf((charged, headAt)), Timeout.InfiniteTimeSpan);

                    // a cancel came for it while it came: read to its end, and dropped
                    if (waiting.IsCancelled)
                    {
                        reader.AdvanceTo(pieces.End);

                        continue;
                    }

                    if (length + count > body.Length)
                    {
                        Array.Resize(ref body, Math.Min(Math.Max(length + count, 2 * body.Length), _maximumBodyBytes));
                    }

                    pieces.CopyTo(body.AsSpan(length));
                    reader.AdvanceTo(pieces.End);
                    length += count;

                    if (!isClassified && length >= HttpTransport.PrefixBytes)
                    {
                        isClassified = true;

                        if (_port.Classify(body.AsSpan(0, HttpTransport.PrefixBytes), (connection, waiting)) is { } refused)
                        {
                            return (null, refused);
                        }
                    }

                    if (result.IsCompleted)
                    {
                        break;
                    }
                }
            }
            finally
            {
                rate?.Dispose();

                // given back by its exchange: once handed on, for a body read whole (spec 15.12)
                waiting.Charge(charged);
            }

            var (isGone, isEnded) = _port.FinishBody((connection, waiting));

            if (isGone)
            {
                return (null, Unknown);
            }

            if (isEnded)
            {
                return (null, null);
            }

            if (waiting.Prefix is not { } prefix)
            {
                return (null, Malformed);
            }

            // its cancel came first, or while it came: dropped, and ended empty
            return waiting.IsCancelled ? (null, Nothing) : ((body.AsSpan(0, length).ToArray(), prefix.CallId, prefix.Kind), null);
        }

        // an envelope whole, handed on: a request waits for its answer, its head waiting 40 ms for it;
        // a cancel ends the exchange of its call, or buries its call id; any other ends empty
        private async Task<End?> Hand(HttpContext context, (TConnection Connection, Waiting Waiting, (byte[] Bytes, uint CallId, EnvelopeKind Kind) Envelope) call)
        {
            var (connection, waiting, (bytes, callId, kind)) = call;

            // * each envelope with the address and port of its own exchange, read as section 15.12 reads
            // them, which may differ from its connect's (spec 15.1)
            var address = _port.AddressOf(context);
            var handed = new TransportMessage(bytes, false)
            {
                Address = address,
                CallerAddress = address is null ? null : new CallerAddress.Ip(address),
                Port = context.Connection.RemotePort,
            };

            // a request is handed on with the credential its exchange carried; no other envelope is
            if (kind == EnvelopeKind.Request)
            {
                handed = handed with { Credential = HostsAndOrigins.CredentialOf(context.Request.Headers.Authorization) };
            }

            await _port.Handing(connection);

            // ! told as one with its connection's close, never after it: its connection gone, its
            // client learns it, nothing handed on. While its router paused its connection, it waits
            // at its gate, in order, outside any telling, its body still charged (spec 15.12)
            HandOff handOff;

            try
            {
                var handing = _port.HandOn((connection, waiting, handed));

                // ! a request held at its gate whose answer comes as it waits: answered now, and
                // never handed on, the resume finding it answered (spec 15.12)
                if (kind == EnvelopeKind.Request && !handing.IsCompleted)
                {
                    var first = await Task.WhenAny(handing, waiting.Ended.Task);

                    handOff = first == handing ? await handing : HandOff.Answered;
                }
                else
                {
                    handOff = await handing;
                }
            }
            finally
            {
                Release(waiting);
            }

            if (kind != EnvelopeKind.Request)
            {
                if (handOff == HandOff.Gone)
                {
                    return Unknown;
                }

                if (kind == EnvelopeKind.Cancel)
                {
                    _port.Cancel((connection, callId));
                }

                return Nothing;
            }

            // answered first, or its connection gone, which its exchange ended with
            if (handOff != HandOff.Told)
            {
                return await Reply(context, (connection, waiting));
            }

            // still waiting — not answered as it came — its head waits 40 ms for its answer, then goes
            // alone, so its client knows the router has it; and it waits for its answer no longer than
            // it may (spec 15.7)
            _port.WaitAfterHandOff((connection, waiting, callId));

            return await Reply(context, (connection, waiting));
        }

        // when a body that brought `received` bytes since its head is due: at its head's reading plus
        // the longer of its grace and those bytes at its rate, in whole milliseconds; at once past it
        private TimeSpan DueOf((long Received, long HeadAt) body)
        {
            var allowed = Math.Max(
                (long)_bounds.BodyGracePeriod.TotalMilliseconds,
                ((body.Received * 1_000) + _bounds.MinimumBodyBytesPerSecond - 1) / _bounds.MinimumBodyBytesPerSecond);
            var left = TimeSpan.FromMilliseconds(allowed) - _bounds.Clock.GetElapsedTime(body.HeadAt);

            // ! a millisecond at least, counted whole: Bead arms no timer for less (decision 0011)
            return TimeSpan.FromMilliseconds(Math.Max(1, Math.Ceiling(left.TotalMilliseconds)));
        }

        // a request's answer, once it comes: written, or how its exchange ends instead — its connection
        // gone once its request was handed on, its head goes before its exchange is cut: a request
        // handed on ran, which no refusal may deny
        private async Task<End?> Reply(HttpContext context, (TConnection Connection, Waiting Waiting) call)
        {
            var (connection, waiting) = call;
            var ended = waiting.Ended.Task;

            // * its head goes here, on its own flow, never on its timer's: once its request waited
            // 40 ms unanswered; an answer within them goes whole, its length with its head (spec 15.7)
            await Task.WhenAny(ended, waiting.HeadDue.Task).WaitAsync(context.RequestAborted);

            // ! its head's due, not this flow's turn, decides: an answer that comes after its 40 ms, before
            // this flow runs again, still goes chunked behind its head; due and ended are set under one
            // lock, so a due head is one its answer came after
            if (waiting.HeadDue.Task.IsCompleted)
            {
                await HttpServerFields.SendHead(context);
            }

            var ending = await ended.WaitAsync(context.RequestAborted);

            if (ending.IsGone)
            {
                if (ending.IsDelivered)
                {
                    await HttpServerFields.SendHead(context);
                }

                if (context.Response.HasStarted)
                {
                    context.Abort();

                    return null;
                }

                return Unknown;
            }

            if (ending.End is { } end)
            {
                return end;
            }

            if (_port.Answering() is { } answering)
            {
                await answering(context.RequestAborted);
            }

            try
            {
                if (!context.Response.HasStarted)
                {
                    context.Response.StatusCode = StatusCodes.Status200OK;
                    HttpServerFields.StampOf(context.Response);
                    context.Response.ContentType = HttpTransport.MediaType;
                    context.Response.ContentLength = ending.Bytes.Length;
                }

                // * at its pace: past it, its exchange is lost, its connection dropped, reported
                void Lost()
                {
                    waiting.Written.TrySetException(new IOException("the exchange's socket held its answer past its deadline"));
                }

                void Dropped()
                {
                    _port.Drop((connection, ServerBounds.LateOf((_bounds.MinimumSendBytesPerSecond, _bounds.SendGracePeriod))));
                }

                if (await WritePaced(context, new PacedAnswer { Bytes = ending.Bytes, Lost = Lost, Dropped = Dropped, Writing = _port.WritingOf(connection), BytesPerSecond = _bounds.MinimumSendBytesPerSecond, Grace = _bounds.SendGracePeriod, Platform = _bounds.Platform }))
                {
                    return null;
                }

                await HttpServerFields.Complete(context);
                waiting.Written.TrySetResult();
            }
            catch (Exception reason) when (reason is IOException or OperationCanceledException)
            {
                waiting.Written.TrySetException(new IOException("the exchange closed before its answer went out", reason));
            }

            return null;
        }
    }

    // what a hand-on came to: told to the router; or not, its request answered as it came, or its
    // connection gone
    private enum HandOff
    {
        Told,
        Answered,
        Gone,
    }

    // what an exchange waiting on the transport ends with: an answer's envelope or a listen's batch,
    // the number of a batch's first, an end of the transport's own, or its connection gone — after
    // its request was handed on, or before
    private sealed record Ending
    {
        public ReadOnlyMemory<byte> Bytes { get; init; }

        public long? Sequence { get; init; }

        public End? End { get; init; }

        public bool IsGone { get; init; }

        // its request went on to the router before its connection went: its head goes, then its
        // exchange is cut
        public bool IsDelivered { get; init; }
    }

    // an exchange of an envelope, from its first 8 bytes to its end; touched under the lock
    private sealed class Waiting
    {
        // what its first 8 bytes said, once they came
        public (uint CallId, EnvelopeKind Kind)? Prefix { get; set; }

        // a cancel came for it while its body was still coming: it is read to its end, then 204
        public bool IsCancelled { get; set; }

        // its request went on to the router, which owes it an answer
        public bool IsDelivered { get; set; }

        // the transport ended it — an answer, a 204, a refusal, its connection closed — so its close is no loss
        public bool IsEnded { get; set; }

        // sends its head once its request waited 40 ms unanswered, then ends its connection, as lost,
        // once it waited past the exchange timeout, counted from its hand-off (spec 15.7)
        public ITimer? Timer { get; set; }

        // what its body holds of the server's budget, until handed on or ended
        private long _charged;

        // what reads its body, while it still comes: its connection's close ends the read
        public PipeReader? Reading { get; set; }

        public TaskCompletionSource<Ending> Ended { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        // its request waited 40 ms unanswered from its hand-off: its head goes alone (spec 15.7)
        public TaskCompletionSource HeadDue { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        // its answer, once written: what its send settles on
        public TaskCompletionSource Written { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        // its body's bytes, charged to the server's budget
        public void Charge(long bytes)
        {
            Interlocked.Exchange(ref _charged, bytes);
        }

        // what it charged, taken once, nothing after
        public long TakeCharge()
        {
            return Interlocked.Exchange(ref _charged, 0);
        }
    }
}
