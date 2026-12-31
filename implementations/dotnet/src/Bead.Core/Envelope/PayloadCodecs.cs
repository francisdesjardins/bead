using System.Text.Json;

namespace Bead;

/// <summary>
/// How one encoding reads a payload and writes a value; what does not read, or write, throws a
/// <see cref="FormatException"/>, its refusal.
/// </summary>
/// <typeparam name="T">The value a payload holds.</typeparam>
public interface IPayloadCodec<T>
{
    /// <summary>
    /// The value a payload holds; one that does not read throws a <see cref="FormatException"/>, its
    /// refusal, and anything else it throws is the side's own error (spec 9.0, 17.2).
    /// </summary>
    T Decode(ReadOnlyMemory<byte> payload);

    /// <summary>The payload of a value; one that does not write throws.</summary>
    ReadOnlyMemory<byte> Encode(T value);
}

/// <summary>
/// A codec of a protobuf message, which it names: two copies generated of one message are one
/// payload, though the platform makes them two types. An application's own codec names none.
/// </summary>
internal interface IMessageCodec
{
    /// <summary>Its message's full name.</summary>
    string Message { get; }

    /// <summary>
    /// <paramref name="payload"/>, which it wrote, with each map's entries in the order of their keys: protobuf
    /// leaves that order to a writer (Encoding, "Maps"), so two writings of one message can differ by it.
    /// </summary>
    ReadOnlyMemory<byte> InOrder(ReadOnlyMemory<byte> payload);
}

/// <summary>A payload as a codec wrote it, and that codec where it is a protobuf message's.</summary>
internal readonly record struct WrittenPayload(ReadOnlyMemory<byte> Bytes, IMessageCodec? Codec)
{
    /// <summary>
    /// Whether <paramref name="other"/> says the same to who reads it: the same bytes, or the same once each
    /// protobuf map's entries are in one order.
    /// </summary>
    public bool IsSameAs(WrittenPayload other)
    {
        // putting entries in order changes no length
        return Bytes.Span.SequenceEqual(other.Bytes.Span)
            || (Bytes.Length == other.Bytes.Length && InOrder().Span.SequenceEqual(other.InOrder().Span));
    }

    private ReadOnlyMemory<byte> InOrder()
    {
        return Codec is null ? Bytes : Codec.InOrder(Bytes);
    }
}

/// <summary>What a payload is told apart by: its message's full name where its codec names one, else its type.</summary>
internal readonly record struct PayloadIdentity(Type Value, string? Message)
{
    /// <summary>The identity of what <paramref name="codec"/> reads and writes, when one is known.</summary>
    public static PayloadIdentity Of<T>(IPayloadCodec<T>? codec)
    {
        return new PayloadIdentity(typeof(T), (codec as IMessageCodec)?.Message);
    }

    /// <summary>Whether <paramref name="other"/> is the same payload, of the same types or of another copy of its message.</summary>
    public bool IsSameAs(PayloadIdentity other)
    {
        return Message is { } message && other.Message is { } asked
            ? string.Equals(message, asked, StringComparison.Ordinal)
            : Value == other.Value;
    }
}

/// <summary>
/// The codecs of spec section 17, by their encoding's name — <c>raw</c>, <c>text</c> and
/// <c>json</c>, each refusing with a <see cref="FormatException"/> of its reason in 17.2's words —
/// and a codec made of two functions, as gRPC's marshallers are. A protobuf message's is
/// <c>Bead.Protobuf</c>'s <c>ProtoCodecs</c>.
/// </summary>
public static class PayloadCodecs
{
    /// <summary>A <c>raw</c> payload's bytes, as they are (17.3).</summary>
    public static IPayloadCodec<ReadOnlyMemory<byte>> Raw { get; } = new FunctionCodec<ReadOnlyMemory<byte>>(Payloads.ReadRaw, Payloads.WriteRaw);

    /// <summary>A <c>text</c> payload's string, in UTF-8, read strictly (17.4).</summary>
    public static IPayloadCodec<string> Text { get; } = new FunctionCodec<string>(Payloads.ReadText, Payloads.WriteText);

    /// <summary>A <c>json</c> payload's value, read as 17.5 and 17.6 say, written in its canonical form (17.7).</summary>
    public static IPayloadCodec<JsonElement> Json { get; } = new FunctionCodec<JsonElement>(Payloads.ReadJson, Payloads.WriteJson);

    /// <summary>
    /// A codec of <paramref name="decode"/> and <paramref name="encode"/>, for a payload of an
    /// application's own. What does not read throws a <see cref="FormatException"/>, its
    /// refusal, and a request's payload so refused is answered <c>PAYLOAD_UNDECODABLE</c> as any
    /// other's, the refusal's message its detail: a codec an application writes refuses in words of
    /// its own. Anything else its reader throws is the side's own error: a request is answered
    /// <c>PROCEDURE_FAILED</c> and the error reported (spec 9.0, 17.2). One that is none is an
    /// <see cref="ArgumentNullException"/>.
    /// </summary>
    public static IPayloadCodec<T> Of<T>(Func<ReadOnlyMemory<byte>, T> decode, Func<T, ReadOnlyMemory<byte>> encode)
    {
        ArgumentNullException.ThrowIfNull(decode);
        ArgumentNullException.ThrowIfNull(encode);

        return new FunctionCodec<T>(decode, encode);
    }

    /// <summary>
    /// Whether two codecs are one: a message's by its type, one of two functions by those functions, and
    /// any other the same object.
    /// </summary>
    // ! never by `Equals`, which a codec may define: this runs under a manager's lock
    internal static bool AreSame<T>(IPayloadCodec<T> known, IPayloadCodec<T> asked)
    {
        return ReferenceEquals(known, asked)
            || (known is IMessageCodec && known.GetType() == asked.GetType())
            || (known is FunctionCodec<T> functions && asked is FunctionCodec<T> others && functions.IsOf(others));
    }

    // a codec of two functions, which it calls as they are
    private sealed class FunctionCodec<T>(Func<ReadOnlyMemory<byte>, T> decode, Func<T, ReadOnlyMemory<byte>> encode) : IPayloadCodec<T>
    {
        private readonly Func<ReadOnlyMemory<byte>, T> _decode = decode;
        private readonly Func<T, ReadOnlyMemory<byte>> _encode = encode;

        public T Decode(ReadOnlyMemory<byte> payload)
        {
            return _decode(payload);
        }

        public ReadOnlyMemory<byte> Encode(T value)
        {
            return _encode(value);
        }

        public bool IsOf(FunctionCodec<T> other)
        {
            return _decode == other._decode && _encode == other._encode;
        }
    }
}
