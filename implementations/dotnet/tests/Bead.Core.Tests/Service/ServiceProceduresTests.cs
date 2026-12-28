namespace Bead.Tests;

/// <summary>
/// The service layer's descriptors and their rules of admission: the twins of the TypeScript side's
/// <c>descriptors.test.ts</c>.
/// </summary>
public sealed class ServiceProceduresTests
{
    // constants

    private static readonly Procedure Echo = new() { ServiceId = 8, ProcedureId = 1, ProcedureName = "echo", ServiceRevision = 1 };

    private static readonly ProcedureBindings<string, string> Bindings = new()
    {
        Admission = AdmissionRule.None,
        Request = PayloadCodecs.Text,
        Result = PayloadCodecs.Text,
    };

    private static readonly ProcedureBindings<string, string, string> NotifyingBindings = new()
    {
        Admission = AdmissionRule.None,
        Notification = PayloadCodecs.Text,
        Request = PayloadCodecs.Text,
        Result = PayloadCodecs.Text,
    };

    // definition

    [Fact]
    public async Task A_plain_request_and_a_command_provide_no_notification_binding()
    {
        IDescribedProcedure request = new RequestProcedure<GreeterProcedures, string, string, NoFailure>(Echo, Bindings);
        IDescribedProcedure command = new CommandProcedure<GreeterProcedures, string, string, NoFailure>(Echo, Bindings);

        await using var link = await ServiceLink.Open();
        Assert.Null(request.NotificationOn(link.Client.Services.Manager, (null, RequesterJudging.None)));
        Assert.Null(command.NotificationOn(link.Client.Services.Manager, (null, RequesterJudging.None)));
    }

    [Fact]
    public void Sets_a_request_s_kind_a_notifying_request_s_and_a_command_s()
    {
        Assert.Equal(ProcedureKind.Request, new RequestProcedure<GreeterProcedures, string, string, NoFailure>(Echo, Bindings).Procedure.ProcedureKind);
        Assert.Equal(ProcedureKind.Notifies, new RequestProcedure<GreeterProcedures, string, string, string, NoFailure>(Echo, NotifyingBindings).Procedure.ProcedureKind);
        Assert.Equal(ProcedureKind.Command, new CommandProcedure<GreeterProcedures, string, string, NoFailure>(Echo, Bindings).Procedure.ProcedureKind);

        // a procedure that states its kind already keeps it, and every other member
        Assert.Equal(
            Echo with { ProcedureKind = ProcedureKind.Command },
            new CommandProcedure<GreeterProcedures, string, string, NoFailure>(Echo with { ProcedureKind = ProcedureKind.Command }, Bindings).Procedure);
    }

    [Fact]
    public void Refuses_a_procedure_that_states_another_kind()
    {
        Assert.Contains("is a command, where its descriptor describes a request", Assert.Throws<ArgumentException>(() =>
        {
            return new RequestProcedure<GreeterProcedures, string, string, NoFailure>(Echo with { ProcedureKind = ProcedureKind.Command }, Bindings);
        }).Message, StringComparison.Ordinal);
        Assert.Throws<ArgumentException>(() =>
        {
            return new RequestProcedure<GreeterProcedures, string, string, string, NoFailure>(Echo with { ProcedureKind = ProcedureKind.Request }, NotifyingBindings);
        });
        Assert.Throws<ArgumentException>(() =>
        {
            return new CommandProcedure<GreeterProcedures, string, string, NoFailure>(Echo with { ProcedureKind = ProcedureKind.Notifies }, Bindings);
        });
    }

    [Fact]
    public void Refuses_a_codec_missing()
    {
        Assert.Throws<ArgumentNullException>(() =>
        {
            return new RequestProcedure<GreeterProcedures, string, string, NoFailure>(Echo, Bindings with { Request = null! });
        });
        Assert.Throws<ArgumentNullException>(() =>
        {
            return new CommandProcedure<GreeterProcedures, string, string, NoFailure>(Echo, Bindings with { Result = null! });
        });
        Assert.Throws<ArgumentNullException>(() =>
        {
            return new RequestProcedure<GreeterProcedures, string, string, string, NoFailure>(Echo, NotifyingBindings with { Notification = null! });
        });
    }

    [Fact]
    public void Refuses_a_descriptor_without_a_procedure()
    {
        Assert.Equal("procedure", Assert.Throws<ArgumentNullException>(() =>
        {
            return new RequestProcedure<GreeterProcedures, string, string, NoFailure>(null!, Bindings);
        }).ParamName);
        Assert.Equal("procedure", Assert.Throws<ArgumentNullException>(() =>
        {
            return new RequestProcedure<GreeterProcedures, string, string, string, NoFailure>(null!, NotifyingBindings);
        }).ParamName);
        Assert.Equal("procedure", Assert.Throws<ArgumentNullException>(() =>
        {
            return new CommandProcedure<GreeterProcedures, string, string, NoFailure>(null!, Bindings);
        }).ParamName);
    }

    [Fact]
    public void Makes_a_rule_of_every_call_a_session_or_a_hook_by_its_name()
    {
        Assert.Equal((null, null, "loud"), (AdmissionRule.None.HookName, AdmissionRule.Session.HookName, AdmissionRule.Hook("loud").HookName));
        Assert.Equal(AdmissionRule.Hook("loud"), AdmissionRule.Hook("loud"));
        Assert.NotEqual(AdmissionRule.None, AdmissionRule.Session);
        Assert.Throws<ArgumentException>(() =>
        {
            return AdmissionRule.Hook("");
        });
        Assert.Throws<ArgumentException>(() =>
        {
            return ListedAdmissionRule.Hook("");
        });

        // * a rule of several is its list, in its order: the same rules are the same admission, and in
        // another order another
        var loud = ListedAdmissionRule.Hook("loud");
        var several = AdmissionRule.AllOf([ListedAdmissionRule.Session, loud]);

        Assert.Equal([null, "loud"], several.Rules.Select((rule) =>
        {
            return rule.HookName;
        }));
        Assert.Null(several.HookName);
        Assert.Empty(AdmissionRule.Session.Rules);
        Assert.Equal(AdmissionRule.AllOf([ListedAdmissionRule.Session, ListedAdmissionRule.Hook("loud")]), several);
        Assert.Equal(AdmissionRule.AllOf([ListedAdmissionRule.Session, loud]).GetHashCode(), several.GetHashCode());
        Assert.NotEqual(AdmissionRule.AllOf([loud, ListedAdmissionRule.Session]), several);
    }

    [Fact]
    public void Refuses_an_admission_of_several_rules_that_holds_fewer_than_two_or_one_twice()
    {
        var loud = ListedAdmissionRule.Hook("loud");

        foreach (var rules in new IReadOnlyList<ListedAdmissionRule>[]
        {
            [],
            [ListedAdmissionRule.Session],
            [ListedAdmissionRule.Session, ListedAdmissionRule.Session],
            [loud, ListedAdmissionRule.Session, ListedAdmissionRule.Hook("loud")],
            [ListedAdmissionRule.Session, null!],
        })
        {
            Assert.StartsWith(
                "an admission of several rules holds two or more, a session or a hook by name, each once",
                Assert.Throws<ArgumentException>(() =>
                {
                    return AdmissionRule.AllOf(rules);
                }).Message,
                StringComparison.Ordinal);
        }

        Assert.Throws<ArgumentNullException>(() =>
        {
            return AdmissionRule.AllOf(null!);
        });

        // the list given stays its caller's: the rule holds a copy
        var given = new List<ListedAdmissionRule> { ListedAdmissionRule.Session, loud };
        var several = AdmissionRule.AllOf(given);

        given.Clear();
        Assert.Equal([ListedAdmissionRule.Session, loud], several.Rules);
    }
}
