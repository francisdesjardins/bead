using Bead;
using Hello.V1;

namespace Hello.Resolvers;

/// <summary>Hello's resolvers, a static class a procedure, and its server's options.</summary>
internal static class HelloResolversOf
{
    /// <summary>
    /// The options of Hello's server: its hook admits to <c>countDown</c> a connection
    /// <c>sayHello</c> greeted.
    /// </summary>
    public static ServiceServerOptions<HelloProcedures> ServerOptions(Dependencies dependencies)
    {
        return new()
        {
            Admissions = new HelloAdmissions
            {
                Greeted = new AdmissionHook
                {
                    Admits = (request) =>
                    {
                        return dependencies.Greeted.ContainsKey(request.ConnectionHandle);
                    },
                    Detail = "say hello first",
                },
            },
        };
    }

    /// <summary>The resolvers of Hello, over what it sends.</summary>
    public static HelloResolvers Of(Dependencies dependencies, HelloOutbound hello)
    {
        return new()
        {
            SayHello = Hello.SayHello.Of(dependencies, hello),
            CountDown = Hello.CountDown.Of(dependencies, hello),
        };
    }
}
