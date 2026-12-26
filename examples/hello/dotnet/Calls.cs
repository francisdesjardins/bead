using System.Collections.Concurrent;
using Bead;
using Hello.V1;

namespace Hello;

/// <summary>Hello's calls, and the lines they print, which the TypeScript half prints alike.</summary>
internal static class Calls
{
    // LF, as the TypeScript half writes it, on every platform
    internal static void Say(string line)
    {
        Console.Out.Write($"{line}\n");
    }

    /// <summary>Calls each procedure of Hello, and prints what each answered, a line each.</summary>
    public static async Task CallHello(HelloClient hello)
    {
        // its hook admits it only once this connection said hello
        try
        {
            await hello.CountDown(new CountDownRequest { From = 3 });
        }
        catch (FailureException exception) when (exception.IsProtocol(ProtocolCode.AccessDenied))
        {
            Say($"countDown before sayHello: {exception.Message}");
        }

        Say($"sayHello Bead: {Escaped.Of((await hello.SayHello(new SayHelloRequest { Name = "Bead" })).Greeting)}");
        // given no name, the server asks this client's by askName
        Say($"sayHello, nameless: {Escaped.Of((await hello.SayHello(new SayHelloRequest { Name = "" })).Greeting)}");

        // the rule of its request refuses it: 10 at most
        try
        {
            await hello.CountDown(new CountDownRequest { From = 11 });
        }
        catch (FailureException exception) when (exception.IsProtocol(ProtocolCode.PayloadInvalid))
        {
            Say($"countDown from 11: {exception.Message}");
        }

        var ticks = new ConcurrentQueue<int>();
        var counted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var registration = await hello.Notifications.CountDown.Register(new CountDownRequest { From = 3 }, (tick) =>
        {
            ticks.Enqueue(tick.Remaining);

            if (tick.Remaining == 0)
            {
                counted.TrySetResult();
            }

            return Task.CompletedTask;
        });

        await counted.Task;
        await registration.Unregister();
        Say($"countDown from 3: {string.Join(' ', ticks)}");

        // askName has no name left to answer: the service's own failure, by its name
        try
        {
            await hello.SayHello(new SayHelloRequest { Name = "" });
        }
        catch (FailureException exception) when (HelloFailures.Is(exception, HelloFailures.SayHello.Nameless))
        {
            Say($"sayHello, nameless again: NAMELESS, {Escaped.Of(exception.Detail)}");
        }
    }
}
