using Bead;
using Hello.V1;

namespace Hello.Resolvers.Hello;

/// <summary>The resolver of <c>countDown</c>.</summary>
internal static class CountDown
{
    /// <summary>
    /// Answers the ticks it will notify, then notifies them to its caller's connection alone. A count
    /// past 10 never comes here: its request's rule refuses it first.
    /// </summary>
    public static ServiceNotificationResolverCallback<CountDownRequest, CountDownResponse, NoFailure> Of(Dependencies dependencies, HelloOutbound hello)
    {
        _ = dependencies;

        return async (request, response) =>
        {
            var caller = hello.To(request.ConnectionHandle);
            var from = request.Payload.From;

            await response.Answer(new CountDownResponse { Ticks = from + 1 });

            for (var remaining = from; remaining >= 0; remaining -= 1)
            {
                await caller.Notify.CountDown(new Tick { Remaining = remaining });
            }
        };
    }
}
