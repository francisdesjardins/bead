namespace Bead.Tests;

/// <summary>
/// <see cref="ListenerGuard"/>: how every transport, router and manager tells its events, each
/// listener within its own guard, as the TypeScript side's tell theirs.
/// </summary>
public sealed class ListenerGuardTests
{
    // constants

    private const string Handle = "type=WS;ip=127.0.0.1;port=1;ordinal=1";

    // definition

    [Fact]
    public void Calls_each_listener_though_one_throws_reporting_the_throw_with_its_connection()
    {
        var reported = new List<(Exception Reason, string? ConnectionHandle)>();
        var guard = new ListenerGuard((reason, connectionHandle) =>
        {
            reported.Add((reason, connectionHandle));
        });
        var thrown = new InvalidOperationException("a listener that throws");
        var messages = new List<(byte Value, string ConnectionHandle)>();
        Action<TransportMessage, string>? message = null;

        message += (_, _) =>
        {
            throw thrown;
        };
        message += (received, connectionHandle) =>
        {
            messages.Add((received.Bytes.Span[0], connectionHandle));
        };
        const string A = "type=WS;ip=10.0.0.1;port=1;ordinal=1";
        const string B = "type=WS;ip=10.0.0.2;port=2;ordinal=2";

        guard.Tell(message, (new TransportMessage(new byte[] { 1 }, false), A));
        guard.Tell(message, (new TransportMessage(new byte[] { 2 }, false), B));
        Assert.Equal([((byte)1, A), ((byte)2, B)], messages);
        var told = new List<string>();
        Action<string>? connection = null;
        Action<bool, string>? close = null;
        Action<bool, bool>? closed = null;
        Action? reconnect = null;

        connection += (_) =>
        {
            throw thrown;
        };
        connection += (connectionHandle) =>
        {
            told.Add($"connection {connectionHandle}");
        };
        close += (_, _) =>
        {
            throw thrown;
        };
        close += (wasClean, connectionHandle) =>
        {
            told.Add($"close {wasClean} {connectionHandle}");
        };

        // a client's event carries no connection: its throw is reported with none
        closed += (_, _) =>
        {
            throw thrown;
        };
        closed += (wasClean, wasQuick) =>
        {
            told.Add($"closed {wasClean} {wasQuick}");
        };

        // nor does its reconnection, which carries nothing
        reconnect += () =>
        {
            throw thrown;
        };
        reconnect += () =>
        {
            told.Add("reconnect");
        };

        guard.Tell(connection, Handle);
        guard.Tell(close, (false, Handle));
        guard.Tell(closed, (true, false));
        guard.Tell(reconnect);

        // nobody listening: nothing told, nothing reported
        guard.Tell<string>(null, Handle);
        guard.TellAbout<string>(null, ("nobody", Handle));

        // the handle given beside the arguments, for an event that carries it elsewhere or not at all
        Action<string>? about = null;
        Action<int, bool>? aboutTwo = null;

        about += (_) =>
        {
            throw thrown;
        };
        about += (argument) =>
        {
            told.Add($"about {argument}");
        };
        aboutTwo += (_, _) =>
        {
            throw thrown;
        };
        aboutTwo += (first, last) =>
        {
            told.Add($"about {first} {last}");
        };

        guard.TellAbout(about, ("one", A));
        guard.TellAbout(about, ("none", null));
        guard.TellAbout(aboutTwo, new() { First = 1, Last = true, ConnectionHandle = B });

        Assert.Equal([$"connection {Handle}", $"close False {Handle}", "closed True False", "reconnect", "about one", "about none", "about 1 True"], told);
        Assert.Equal([(thrown, A), (thrown, B), (thrown, Handle), (thrown, Handle), (thrown, null), (thrown, null), (thrown, A), (thrown, null), (thrown, B)], reported);
        Assert.All(reported, (report) =>
        {
            Assert.Same(thrown, report.Reason);
        });
    }

    [Fact]
    public void Reports_a_throw_of_a_listener_told_no_connection_with_the_empty_handle()
    {
        var reported = new List<(Exception Reason, string? ConnectionHandle)>();
        var guard = new ListenerGuard((reason, connectionHandle) =>
        {
            reported.Add((reason, connectionHandle));
        });
        var thrown = new InvalidOperationException("a listener that throws");
        var told = new List<TransportServerRefusal>();
        var refusal = new TransportServerRefusal { Address = "127.0.0.1", Authority = "rebind.example:8080", Port = 50_000, Reason = "host-refused", Status = 403 };
        Action<TransportServerRefusal>? refused = null;

        // a refusal names no connection: its listener's throw is reported with none, which a
        // transport reports with the empty handle, and the listeners after it are told all the same
        refused += (_) =>
        {
            throw thrown;
        };
        refused += told.Add;

        guard.Tell(refused, refusal);

        Assert.Equal([refusal], told);
        Assert.Equal([(thrown, null)], reported);
    }

    // spec 15.1
    [Fact]
    public void TellError_tells_Error_to_each_listener_within_a_guard_dropping_what_one_throws()
    {
        var told = new InvalidOperationException("told");
        var heard = new List<(Exception Reason, string ConnectionHandle)>();
        Action<Exception, string>? error = null;

        // none listening: nothing told, nothing thrown
        ListenerGuard.TellError(error, (told, Handle));

        error += (_, _) =>
        {
            throw new InvalidOperationException("an error listener that throws");
        };
        error += (reason, connectionHandle) =>
        {
            heard.Add((reason, connectionHandle));
        };

        ListenerGuard.TellError(error, (told, Handle));

        Assert.Equal([(told, Handle)], heard);
    }
}
