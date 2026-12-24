using System.ComponentModel;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Text;

namespace Bead;

/// <summary>
/// What a connection's credential comes from: the credential itself, or a provider asked for it at
/// each attempt (decision 0032). A constructor builds each, and a string converts to one by itself.
/// Printed, it says which it holds, never the credential.
/// </summary>
[TypeConverter(typeof(FromText))]
public sealed record CredentialSource
{
    /// <summary>The same credential at each attempt.</summary>
    public CredentialSource(string value)
    {
        ArgumentNullException.ThrowIfNull(value);

        Value = value;
    }

    /// <summary>The credential <paramref name="provider"/> gives at each attempt, under the attempt's token.</summary>
    public CredentialSource(Func<CancellationToken, ValueTask<string>> provider)
    {
        ArgumentNullException.ThrowIfNull(provider);

        Provider = provider;
    }

    /// <summary>The credential; none where a provider gives it.</summary>
    public string? Value { get; }

    /// <summary>What gives the credential at each attempt; none where it is given.</summary>
    public Func<CancellationToken, ValueTask<string>>? Provider { get; }

    /// <summary>The credential <paramref name="value"/>, or none where it is none.</summary>
    [return: NotNullIfNotNull(nameof(value))]
    public static implicit operator CredentialSource?(string? value)
    {
        return value is null ? null : new CredentialSource(value);
    }

    // ! a credential reaches no log, no exception's message and no debugger
    private bool PrintMembers(StringBuilder builder)
    {
        builder.Append(Value is null ? "Provider = set" : "Value = set");

        return true;
    }

    // ! a configuration's binder calls no conversion a type declares: without this converter, a
    // credential a configuration gives would be left out, and nothing said
    private sealed class FromText : TypeConverter
    {
        public override bool CanConvertFrom(ITypeDescriptorContext? context, Type sourceType)
        {
            return sourceType == typeof(string) || base.CanConvertFrom(context, sourceType);
        }

        public override object? ConvertFrom(ITypeDescriptorContext? context, CultureInfo? culture, object value)
        {
            return value is string credential ? new CredentialSource(credential) : base.ConvertFrom(context, culture, value);
        }
    }
}
