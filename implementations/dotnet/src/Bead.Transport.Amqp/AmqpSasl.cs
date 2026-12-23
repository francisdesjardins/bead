using System.Net;
using System.Text;
using Amqp;
using Amqp.Sasl;
using Amqp.Types;

namespace Bead.Transport.Amqp;

/// <summary>
/// The SASL of a link, PLAIN under its id and password or EXTERNAL under its client certificate,
/// whose init names its broker as its TLS server name does: a domain without its final dot, an
/// address as read without brackets (spec 13.4, 15.33; AMQP 1.0 security §5.3.3.2), whatever host
/// name its library hands it, in the clear as under TLS. It derives from its library's profile, the
/// one way AMQPNetLite takes a SASL mechanism, as <see cref="RacingTransportProvider"/> derives from
/// its library's provider. Its initial responses are its library's own.
/// </summary>
internal sealed class NamingSaslProfile : SaslProfile
{
    private const string PlainName = "PLAIN";
    private const string ExternalName = "EXTERNAL";

    private readonly string _hostName;
    // PLAIN's user and password, none under EXTERNAL
    private readonly NetworkCredential? _plain;

    private NamingSaslProfile(string host, NetworkCredential? plain)
        : base(plain is null ? ExternalName : PlainName)
    {
        _hostName = UrlHost.TlsServerNameOf(host) ?? host;
        _plain = plain;
    }

    /// <summary>PLAIN under <paramref name="credential"/>'s user and password, naming <paramref name="host"/>, bare.</summary>
    public static NamingSaslProfile PlainOf(string host, NetworkCredential credential)
    {
        ArgumentNullException.ThrowIfNull(host);
        ArgumentNullException.ThrowIfNull(credential);

        return new NamingSaslProfile(host, credential);
    }

    /// <summary>EXTERNAL, its broker mapping its client certificate to its user, naming <paramref name="host"/>, bare.</summary>
    public static NamingSaslProfile ExternalOf(string host)
    {
        ArgumentNullException.ThrowIfNull(host);

        return new NamingSaslProfile(host, null);
    }

    /// <inheritdoc/>
    protected override ITransport UpgradeTransport(ITransport transport)
    {
        return transport;
    }

    /// <inheritdoc/>
    protected override DescribedList GetStartCommand(string hostname)
    {
        // * PLAIN's response as RFC 4616 writes it, no authorization identity; EXTERNAL's empty, as
        // its library sends it
        return new SaslInit { Mechanism = Mechanism, InitialResponse = _plain is null ? [] : ResponseOf(_plain), HostName = _hostName };
    }

    /// <inheritdoc/>
    protected override DescribedList? OnCommand(DescribedList command)
    {
        ArgumentNullException.ThrowIfNull(command);

        // as its library's profiles answer: PLAIN nothing; EXTERNAL an init with its outcome, its
        // mechanisms with nothing, and anything else, a challenge say, refused
        if (_plain is not null || command is SaslMechanisms)
        {
            return null;
        }

        return command is SaslInit ? new SaslOutcome { Code = SaslCode.Ok } : throw new AmqpException(ErrorCode.NotAllowed, command.ToString());
    }

    // \0user\0password, in UTF-8
    private static byte[] ResponseOf(NetworkCredential plain)
    {
        return [0, .. Encoding.UTF8.GetBytes(plain.UserName), 0, .. Encoding.UTF8.GetBytes(plain.Password)];
    }
}
