using System.Text.Json;
using Bead.Interop;

namespace Bead.Tests;

/// <summary>A service's whole set of resolvers registered at once, over the interop's generated code.</summary>
public sealed class ServiceResolverSetTests
{
    // constants

    // a hook that admits nobody
    private static readonly AdmissionHook Closed = new()
    {
        Admits = (_) =>
        {
            return false;
        },
    };

    // helpers

    private static InteropServer Unoffered()
    {
        return new InteropServer(new ServiceServerOptions<InteropProcedures>
        {
            Admissions = new InteropAdmissions { Known = Closed, Nobody = Closed, Writer = Closed },
        });
    }

    private static Task Echo(RequestProps<JsonElement> request, IServiceResponse<JsonElement, NoFailure> response)
    {
        return response.Answer(request.Payload);
    }

    private static InteropResolvers Resolvers()
    {
        return new InteropResolvers
        {
            Echo = Echo,
            Fail = (request, response) =>
            {
                return response.Answer(request.Payload);
            },
            Slow = Echo,
            Cancellations = Echo,
            Denied = Echo,
            Broken = Echo,
            Bytes = Echo,
            Ask = Echo,
            Ticks = (request, response) =>
            {
                return response.Answer(request.Payload);
            },
            Tick = Echo,
            Login = Echo,
            Logout = Echo,
            Whoami = Echo,
            Register = (request, response) =>
            {
                return response.Answer(request.Payload);
            },
            Unregister = Echo,
            EndSession = Echo,
            EndSessionsOf = Echo,
            Checked = Echo,
            Guarded = Echo,
            Barred = Echo,
        };
    }

    // definition

    [Fact]
    public async Task Registers_every_resolver_of_a_set_before_its_offer_and_after_it()
    {
        var sent = JsonSerializer.SerializeToElement("Bead");

        foreach (var offeredFirst in new[] { false, true })
        {
            await using var link = await ServiceLink.Open();
            var service = Unoffered();

            if (offeredFirst)
            {
                service.Offer(link.Server);
                service.On(Resolvers());
            }
            else
            {
                service.On(Resolvers());
                service.Offer(link.Server);
            }

            Assert.Empty(service.ProceduresWithoutResolver());
            Assert.Equal("Bead", (await new InteropClient(link.Client).Echo(sent)).GetString());
        }
    }

    [Fact]
    public void Refuses_a_set_that_holds_a_procedure_registered_already_those_before_it_in_the_contract_s_order_kept()
    {
        var service = Unoffered();

        service.On(InteropProcedures.Slow, Echo);

        var refused = Assert.Throws<ArgumentException>(() =>
        {
            service.On(Resolvers());
        });

        Assert.StartsWith("slow is already a registered resolver", refused.Message, StringComparison.Ordinal);
        Assert.DoesNotContain(service.ProceduresWithoutResolver(), (procedure) =>
        {
            return procedure.ProcedureName is "echo" or "fail" or "slow";
        });
        Assert.Equal(17, service.ProceduresWithoutResolver().Count);
    }

    [Fact]
    public async Task Registers_every_command_s_resolver_of_a_set()
    {
        await using var link = await ServiceLink.Open();
        var service = Unoffered();

        new InteropClient(link.Client).On(new InteropCommandResolvers { Clock = Echo });
        service.Offer(link.Server);

        var answered = await service.To(ServiceLink.Handle).Command.Clock(JsonSerializer.SerializeToElement("noon"));

        Assert.Equal("noon", answered.GetString());
    }
}
