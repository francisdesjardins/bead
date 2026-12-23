using System.Buffers;
using System.Collections.Frozen;
using System.Globalization;
using System.Runtime.CompilerServices;
using Google.Protobuf;
using Google.Protobuf.Reflection;

namespace Bead.Protobuf;

/// <summary>
/// A <c>proto</c> payload's records, read against its message before its stock library reads them
/// (spec 17.9, decision 0028): the check the code beadc generates calls, which refuses what protobuf
/// refuses where a stock library reads on, and reads nothing in the library's place but one thing:
/// a singular closed enum's record of a number its enum declares no value of, which protobuf keeps
/// among the unknown fields and Google.Protobuf would read as the field's (17.9.8), is dropped
/// before the library reads, as every side drops it, through <see cref="ProtoCodecs"/>. It walks
/// the payload once, by the message's own descriptor, and allocates nothing per record. Each
/// message's shape holds what the required walk reads too (17.9.7): its fields protobuf
/// requires, and those that hold a message reaching one; and how deep its known fields can nest,
/// which a writer's depth pass takes (<see cref="ProtoDepth"/>, 17.9.3). A refusal is a
/// <see cref="FormatException"/> of spec 17.2's reason, <c>nested past 100</c> for the depth and
/// <c>not its message</c> for any other, the record refused in its inner exception;
/// <see cref="ProtoCodecs"/> runs it again over what its writer wrote. The TypeScript side's twin
/// is <c>checkProtoRecords</c>, of <c>@francisdesjardins/bead/proto</c>.
/// </summary>
public static class ProtoRecords
{
    // constants

    // * spec 17.9.3: how deep a message nests below the top one, a group and a map's entry each
    // counting as a message
    internal const int Depth = 100;

    // * the reasons a proto codec refuses with, in spec 17.2's words and no others: a refusal's
    // message exactly, what Bead found in its inner exception

    /// <summary>A reader's reason for bytes that are no encoding of its message.</summary>
    internal const string NotItsMessage = "not its message";

    /// <summary>A reader's and a writer's reason for a message nested more than 100 deep below the top one.</summary>
    internal const string NestedPast100 = "nested past 100";

    /// <summary>A reader's and a writer's reason for a message that leaves a required field unset.</summary>
    internal const string RequiredUnset = "a required field unset";

    /// <summary>Protocol Buffers Encoding, Message Structure: the wire type of a varint.</summary>
    private const int Varint = 0;

    /// <summary>Protocol Buffers Encoding, Message Structure: the wire type of a fixed 64-bit value.</summary>
    private const int I64 = 1;

    /// <summary>Protocol Buffers Encoding, Message Structure: the wire type of a length-delimited record.</summary>
    private const int Len = 2;

    /// <summary>Protocol Buffers Encoding, Message Structure: the wire type of a group's start, deprecated.</summary>
    private const int SGroup = 3;

    /// <summary>Protocol Buffers Encoding, Message Structure: the wire type of a group's end, deprecated.</summary>
    private const int EGroup = 4;

    /// <summary>Protocol Buffers Encoding, Message Structure: the wire type of a fixed 32-bit value.</summary>
    private const int I32 = 5;

    /// <summary>Protocol Buffers Encoding, Message Structure: a tag's wire type, its low three bits.</summary>
    private const int WireTypeMask = 7;

    /// <summary>Protocol Buffers Encoding, Message Structure: where a tag holds its field number, above its wire type.</summary>
    private const int FieldNumberShift = 3;

    /// <summary>Protocol Buffers Encoding, Base 128 Varints: the most significant bit, set on each byte but a varint's last.</summary>
    private const int ContinuationBit = 0x80;

    /// <summary>Protocol Buffers Encoding, Base 128 Varints: the lower 7 bits of a byte, its digit.</summary>
    private const int DigitMask = 0x7F;

    /// <summary>Protocol Buffers Encoding, Base 128 Varints: the bits of a digit, 7 a byte.</summary>
    private const int DigitBits = 7;

    /// <summary>Protocol Buffers Encoding, Base 128 Varints: the longest varint, 10 bytes, for 64 bits.</summary>
    private const int LongestVarint = 10;

    /// <summary>Protocol Buffers Encoding, Message Structure: the longest tag, a varint within 32 bits, 5 bytes.</summary>
    private const int LongestTag = 5;

    /// <summary>Protocol Buffers Encoding, Base 128 Varints: the largest 10th byte of a varint within 64 bits, its one bit.</summary>
    private const int LargestLastByte64 = 0x01;

    /// <summary>Protocol Buffers Encoding, Message Structure: the largest 5th byte of a tag within 32 bits, its four bits.</summary>
    private const int LargestLastByte32 = 0x0F;

    // each message's shape, built once from its descriptor and held as long as the descriptor is
    private static readonly ConditionalWeakTable<MessageDescriptor, Shape> Shapes = [];

    // helpers

    /// <summary>The shape of <paramref name="message"/>, built at its first use and cached by its descriptor.</summary>
    internal static Shape ShapeOf(MessageDescriptor message)
    {
        return Shapes.GetValue(message, (descriptor) =>
        {
            return new Shape(descriptor);
        });
    }

    // definition

    /// <summary>
    /// Checks <paramref name="bytes"/> against the records of <paramref name="message"/>, at every
    /// depth: refused, a tag of more than 5 bytes, past 32 bits or of field number 0; a varint of
    /// more than 10 bytes, or whose 10th byte sets a bit past the 64th, its field known or not,
    /// packed or not; a length past the bytes that follow it; a record past the end of its message;
    /// a packed record whose values do not end at its length; a group closed by another number's
    /// end group or never closed, an end group that closes none, and the wire types 6 and 7; a
    /// message nested more than 100 deep below the top one (17.9.3); a field the message declares
    /// at a wire type its type does not take (17.9.5); and a map's entry with a field other than
    /// its key and its value (17.9.6). An unknown length-delimited record is opaque, as protobuf
    /// keeps it.
    /// </summary>
    /// <exception cref="FormatException">The bytes are no encoding of the message, <c>not its message</c>, or nest too deep, <c>nested past 100</c>.</exception>
    public static void Check(ReadOnlySpan<byte> bytes, MessageDescriptor message)
    {
        ArgumentNullException.ThrowIfNull(message);

        Checked(bytes, message);
    }

    /// <summary>
    /// Checks <paramref name="bytes"/> as <see cref="Check"/> does: whether they hold a singular
    /// closed enum's record of a number its enum declares no value of (17.9.8), which
    /// <see cref="Filtered"/> drops.
    /// </summary>
    internal static bool Checked(ReadOnlySpan<byte> bytes, MessageDescriptor message)
    {
        var walk = new Walk(bytes);

        walk.Message(ShapeOf(message), new Frame(bytes.Length, 0, 0));

        return walk.IsUndeclared;
    }

    /// <summary>
    /// <paramref name="bytes"/>, which <see cref="Checked"/> took, without each singular closed
    /// enum's record of a number its enum declares no value of, the length of each record that held
    /// one written again (17.9.8): what protobuf keeps among the unknown fields, Google.Protobuf
    /// then never reads as the field's, as every side drops it, the field holding the last declared
    /// number its records give, or none.
    /// </summary>
    internal static byte[] Filtered(ReadOnlySpan<byte> bytes, MessageDescriptor message)
    {
        var output = new ArrayBufferWriter<byte>(Math.Max(bytes.Length, 1));
        var rewrite = new Rewrite(bytes);

        rewrite.Message(ShapeOf(message), ((bytes.Length, 0), output));

        return output.WrittenSpan.ToArray();
    }

    // what a record of a field the message declares takes, read once from its descriptor
    internal sealed class FieldShape
    {
        private readonly MessageDescriptor? _message;

        private Shape? _shape;

        public FieldShape(FieldDescriptor field, bool isMapEntry)
        {
            Own = WireTypeOf(field.FieldType);
            Width = Own switch
            {
                I64 => 8,
                I32 => 4,
                _ => 0,
            };

            // * a repeated scalar of a numeric type takes its own wire type and the length-delimited,
            // packed or not, as protobuf's parsers must (Encoding, "Packed Repeated Fields")
            IsPackable = field.IsRepeated && Own is Varint or I64 or I32;

            if (field.FieldType is FieldType.Message or FieldType.Group)
            {
                _message = field.MessageType;
            }

            // * spec 17.9.8: a singular field of a closed enum, a map's value apart, which keeps its number
            if (field.FieldType == FieldType.Enum && !field.IsRepeated && !isMapEntry && ProtoEnums.IsClosed(field.EnumType))
            {
                Declared = field.EnumType.Values.Select((value) =>
                {
                    return value.Number;
                }).ToFrozenSet();
            }
        }

        /// <summary>The wire type of its type.</summary>
        public int Own { get; }

        /// <summary>The bytes of each of its values, a fixed width's, or 0 for a varint's.</summary>
        public int Width { get; }

        /// <summary>Whether it takes a packed record too.</summary>
        public bool IsPackable { get; }

        /// <summary>
        /// The numbers its enum declares, where it is a singular field of a closed enum, whose
        /// record of any other sets nothing (17.9.8); null otherwise.
        /// </summary>
        public FrozenSet<int>? Declared { get; }

        /// <summary>
        /// The shape of the message it holds, or null: resolved at its first use, so that a message
        /// can hold itself.
        /// </summary>
        public Shape? Message
        {
            get
            {
                // ! a race resolves the same shape twice, from the one table
                if (_shape is null && _message is not null)
                {
                    _shape = ShapeOf(_message);
                }

                return _shape;
            }
        }

        /// <summary>Whether a record at <paramref name="wireType"/> is one of its type's.</summary>
        public bool Takes(int wireType)
        {
            return wireType == Own || (IsPackable && wireType == Len);
        }

        private static int WireTypeOf(FieldType type)
        {
            return type switch
            {
                FieldType.Double or FieldType.Fixed64 or FieldType.SFixed64 => I64,
                FieldType.Float or FieldType.Fixed32 or FieldType.SFixed32 => I32,
                FieldType.String or FieldType.Bytes or FieldType.Message => Len,
                FieldType.Group => SGroup,
                _ => Varint,
            };
        }
    }

    // a message's fields by their number, each what its records take; its fields protobuf
    // requires, and those that hold a message reaching one (17.9.7); and how deep its known fields
    // can nest (17.9.3)
    internal sealed class Shape
    {
        // an unknown group's: every field it holds unknown
        public static readonly Shape Unknown = new();

        private readonly FrozenDictionary<int, FieldShape> _fields;
        private readonly MessageDescriptor? _message;

        // whether it reaches a required field: 0 until it is known, then 1 for none and 2 for one
        private int _reaches;

        // how deep its known fields can nest a message below it, at most 101: -1 until it is known
        private int _nesting = -1;

        // its fields that hold a message reaching one, once known
        private FieldDescriptor[]? _holding;

        public Shape(MessageDescriptor message)
        {
            _message = message;
            IsMapEntry = message.IsMapEntry;
            _fields = message.Fields.InFieldNumberOrder().ToFrozenDictionary(
                (field) =>
                {
                    return field.FieldNumber;
                },
                (field) =>
                {
                    return new FieldShape(field, IsMapEntry);
                });
            Required = [.. message.Fields.InFieldNumberOrder().Where((field) =>
            {
                return field.IsRequired;
            })];
            Nesting = [.. message.Fields.InFieldNumberOrder().Where((field) =>
            {
                return field.IsMap || field.FieldType is FieldType.Message or FieldType.Group;
            })];
        }

        private Shape()
        {
            _fields = FrozenDictionary<int, FieldShape>.Empty;
            Required = [];
            Nesting = [];
            _reaches = 1;
            _holding = [];
            _nesting = 0;
        }

        /// <summary>Whether it is a map's entry, which holds its key and its value and no other field.</summary>
        public bool IsMapEntry { get; }

        /// <summary>Its fields of <c>LEGACY_REQUIRED</c> presence, by their numbers.</summary>
        public FieldDescriptor[] Required { get; }

        /// <summary>
        /// Whether it or a message it holds, at any depth, has a field of <c>LEGACY_REQUIRED</c>
        /// presence: known by one search over the messages it reaches, cycles among them, nothing
        /// cached before the search ends, so that a message that reaches none costs one lookup after.
        /// </summary>
        public bool ReachesRequired
        {
            get
            {
                // ! a race searches twice, to the same answer
                if (Volatile.Read(ref _reaches) == 0)
                {
                    Volatile.Write(ref _reaches, Searched(_message!) ? 2 : 1);
                }

                return _reaches == 2;
            }
        }

        /// <summary>
        /// Its fields that nest on the wire, by their numbers: those that hold a message, a group and
        /// a delimited field among them, and every map, whose entry is a message, a map of scalars'
        /// too.
        /// </summary>
        public FieldDescriptor[] Nesting { get; }

        /// <summary>
        /// Whether its known fields can nest a message more than 100 deep below it (17.9.3): a cycle
        /// among them, or a path that deep, a map's entry counting as a message, a map of scalars'
        /// among them. Sound for keeping a walk of a value's fields within the bound, never for the
        /// bound itself: any message holds what a reading kept. Known by one search over the
        /// messages it reaches, and cached for each.
        /// </summary>
        public bool NestsPast
        {
            get
            {
                // ! a race searches twice, to the same answer
                if (Volatile.Read(ref _nesting) < 0)
                {
                    SearchNesting(_message!);
                }

                return Volatile.Read(ref _nesting) > Depth;
            }
        }

        /// <summary>
        /// Its fields that hold a message reaching a required field, by their numbers: a singular
        /// field's, a repeated field's items, a map's message values, a group and a delimited field.
        /// </summary>
        public FieldDescriptor[] Holding
        {
            get
            {
                // ! a race builds the same fields twice
                return _holding ??= ReachesRequired
                    ? [.. _message!.Fields.InFieldNumberOrder().Where((each) =>
                    {
                        return HeldOf(each) is { } held && ShapeOf(held).ReachesRequired;
                    })]
                    : [];
            }
        }

        /// <summary>The field of <paramref name="number"/>, or null when the message declares none.</summary>
        public FieldShape? FieldOf(int number)
        {
            return _fields.GetValueOrDefault(number);
        }

        // the message a field holds: its own, or its map's value's; none for a scalar
        private static MessageDescriptor? HeldOf(FieldDescriptor field)
        {
            if (field.IsMap)
            {
                var value = field.MessageType.FindFieldByNumber(2);

                return value.FieldType is FieldType.Message or FieldType.Group ? value.MessageType : null;
            }

            return field.FieldType is FieldType.Message or FieldType.Group ? field.MessageType : null;
        }

        // how deep each message `root` reaches can nest below it, at most 101: every message it
        // reaches found first, one known before taken as it was judged, then each grown from 0 until
        // none grows, so a cycle stops at the cap
        private static void SearchNesting(MessageDescriptor root)
        {
            var found = new List<MessageDescriptor> { root };
            var seen = new HashSet<MessageDescriptor> { root };

            for (var index = 0; index < found.Count; index += 1)
            {
                foreach (var field in found[index].Fields.InFieldNumberOrder())
                {
                    if (HeldOf(field) is { } message && Volatile.Read(ref ShapeOf(message)._nesting) < 0 && seen.Add(message))
                    {
                        found.Add(message);
                    }
                }
            }

            var deepest = found.ToDictionary(
                (message) =>
                {
                    return message;
                },
                (_) =>
                {
                    return 0;
                });

            // how deep a field nests below its message, by how deep the message it holds nests
            int NestingOf(FieldDescriptor field)
            {
                var held = HeldOf(field);
                var below = held is null ? 0 : deepest.GetValueOrDefault(held, Volatile.Read(ref ShapeOf(held)._nesting));

                // * a map's entry is a message on the wire, a map of scalars' among them; its message
                // value one more
                if (field.IsMap)
                {
                    return held is null ? 1 : 2 + below;
                }

                return held is null ? 0 : 1 + below;
            }

            for (var isGrown = true; isGrown;)
            {
                isGrown = false;

                foreach (var message in found)
                {
                    var deep = Math.Min(Depth + 1, message.Fields.InFieldNumberOrder().Select(NestingOf).DefaultIfEmpty(0).Max());

                    if (deep > deepest[message])
                    {
                        deepest[message] = deep;
                        isGrown = true;
                    }
                }
            }

            foreach (var message in found)
            {
                Volatile.Write(ref ShapeOf(message)._nesting, deepest[message]);
            }
        }

        // whether `root` reaches a required field: every message it reaches found first, then those
        // that reach one grown from those that have one, until none is added
        private static bool Searched(MessageDescriptor root)
        {
            var found = new List<MessageDescriptor> { root };
            var seen = new HashSet<MessageDescriptor> { root };
            var holds = new Dictionary<MessageDescriptor, List<MessageDescriptor>>();

            for (var index = 0; index < found.Count; index += 1)
            {
                var each = found[index];
                var held = new List<MessageDescriptor>();

                foreach (var field in each.Fields.InFieldNumberOrder())
                {
                    if (HeldOf(field) is { } message)
                    {
                        held.Add(message);

                        if (seen.Add(message))
                        {
                            found.Add(message);
                        }
                    }
                }

                holds[each] = held;
            }

            var reaching = new HashSet<MessageDescriptor>(found.Where((message) =>
            {
                return message.Fields.InFieldNumberOrder().Any((field) =>
                {
                    return field.IsRequired;
                });
            }));
            var isGrowing = reaching.Count > 0;

            while (isGrowing && !reaching.Contains(root))
            {
                isGrowing = false;

                foreach (var message in found)
                {
                    if (!reaching.Contains(message) && holds[message].Any(reaching.Contains))
                    {
                        reaching.Add(message);
                        isGrowing = true;
                    }
                }
            }

            return reaching.Contains(root);
        }
    }

    // where a message's records end, how deep it is below the top one, and the number of the group it
    // is, or 0
    private readonly record struct Frame(int End, int Depth, int Group);

    // one walk of a payload, its position moving over its bytes
    private ref struct Walk(ReadOnlySpan<byte> bytes)
    {
        private readonly ReadOnlySpan<byte> _bytes = bytes;

        private int _at;

        // whether it met a singular closed enum's record of a number its enum does not declare
        public bool IsUndeclared { get; private set; }

        // the records of a message, up to its end or to the end group that closes it
        public void Message(Shape shape, Frame frame)
        {
            while (_at < frame.End)
            {
                var tag = Tag(frame.End);
                var number = (int)(tag >> FieldNumberShift);
                var wireType = (int)(tag & WireTypeMask);

                if (number == 0)
                {
                    throw Refused("field number 0");
                }

                if (wireType == EGroup)
                {
                    if (number == frame.Group)
                    {
                        return;
                    }

                    throw Refused("an end group that closes no group open");
                }

                var field = shape.FieldOf(number);

                // * spec 17.9.6: where protobuf's reference parsers skip it, one stock library reads it
                // as records
                if (field is null && shape.IsMapEntry)
                {
                    throw Refused("a map's entry with a field other than its key and its value");
                }

                // * spec 17.9.5: where protobuf's reference parsers keep it as unknown, one stock
                // library reads it as its declared type
                if (field is not null && !field.Takes(wireType))
                {
                    throw Refused(string.Create(CultureInfo.InvariantCulture, $"field {number} at a wire type its type does not take"));
                }

                Record(field, (tag, frame));
            }

            if (frame.Group != 0)
            {
                throw Refused("a group never closed");
            }
        }

        // a refusal of the payload as no encoding of its message, what the walk found its inner
        // exception
        private static FormatException Refused(string found)
        {
            return new FormatException(NotItsMessage, new FormatException($"a proto payload holds {found}"));
        }

        // one record after its tag, of a field the message declares, or null
        private void Record(FieldShape? field, (uint Tag, Frame Frame) record)
        {
            var (tag, frame) = record;
            var wireType = (int)(tag & WireTypeMask);

            switch (wireType)
            {
                case Varint:
                    var value = ReadVarint(frame.End);

                    // * spec 17.9.8: a record that sets nothing, which Filtered drops; an enum's
                    // number is its varint's low 32 bits, as protobuf reads an int32
                    if (field?.Declared is { } declared && !declared.Contains(unchecked((int)value)))
                    {
                        IsUndeclared = true;
                    }

                    break;
                case I64:
                    Skip(8, frame.End);
                    break;
                case I32:
                    Skip(4, frame.End);
                    break;
                case Len:
                    var end = Length(frame.End);

                    if (field?.Message is { } message)
                    {
                        Message(message, new Frame(end, Deeper(frame), 0));
                    }
                    else if (field is { IsPackable: true })
                    {
                        Packed(field, end);
                    }
                    else
                    {
                        // ! an unknown record is opaque, as protobuf keeps it; a string's bytes are
                        // its library's to read
                        _at = end;
                    }

                    break;
                case SGroup:
                    // * an unknown group is walked as a message every field of which is unknown
                    Message(field?.Message ?? Shape.Unknown, new Frame(frame.End, Deeper(frame), (int)(tag >> FieldNumberShift)));
                    break;
                default:
                    throw Refused(string.Create(CultureInfo.InvariantCulture, $"the wire type {wireType}"));
            }
        }

        // the depth of a message frame's holds
        private static int Deeper(Frame frame)
        {
            if (frame.Depth >= Depth)
            {
                throw new FormatException(NestedPast100, new FormatException(string.Create(CultureInfo.InvariantCulture, $"a proto payload nests a message more than {Depth} deep below the top one")));
            }

            return frame.Depth + 1;
        }

        // the values of a packed record, which end exactly at its end
        private void Packed(FieldShape field, int end)
        {
            if (field.Width != 0)
            {
                if ((end - _at) % field.Width != 0)
                {
                    throw Refused("a packed record whose values do not end at its length");
                }

                _at = end;

                return;
            }

            // ! a varint that runs past the record's end is refused as cut short
            while (_at < end)
            {
                ReadVarint(end);
            }
        }

        private void Skip(int count, int end)
        {
            if (end - _at < count)
            {
                throw Refused("a record past the end of its message");
            }

            _at += count;
        }

        // a length's varint, and where the bytes it counts end, within the message's
        private int Length(int end)
        {
            var length = ReadVarint(end);

            if (length > (ulong)(end - _at))
            {
                throw Refused("a length past the bytes that follow it");
            }

            return _at + (int)length;
        }

        // a varint of 10 bytes at most, within 64 bits (Encoding, "Base 128 Varints"), within the
        // message
        private ulong ReadVarint(int end)
        {
            var value = 0UL;

            for (var index = 0; index < LongestVarint; index++)
            {
                if (_at >= end)
                {
                    throw Refused("a varint cut short, or past the end of its message");
                }

                var each = _bytes[_at++];

                value |= (ulong)(each & DigitMask) << (DigitBits * index);

                if ((each & ContinuationBit) == 0)
                {
                    // ! a 10th byte past 0x01 sets a bit past the 64th: no unsigned 64-bit integer, so
                    // no encoding, refused here before Google.Protobuf drops those bits
                    if (index == LongestVarint - 1 && each > LargestLastByte64)
                    {
                        throw Refused("a varint past 64 bits");
                    }

                    return value;
                }
            }

            throw Refused("a varint of more than 10 bytes");
        }

        // a tag: a varint of 5 bytes at most, within 32 bits (Encoding, "Message Structure")
        private uint Tag(int end)
        {
            var value = 0U;

            for (var index = 0; index < LongestTag; index++)
            {
                if (_at >= end)
                {
                    throw Refused("a tag cut short, or past the end of its message");
                }

                var each = _bytes[_at++];

                if (index == LongestTag - 1 && each > LargestLastByte32)
                {
                    throw Refused("a tag of more than 5 bytes, or past 32 bits");
                }

                value |= (uint)(each & DigitMask) << (DigitBits * index);

                if ((each & ContinuationBit) == 0)
                {
                    return value;
                }
            }

            throw Refused("a tag of more than 5 bytes, or past 32 bits");
        }
    }

    // one rewrite of a payload Walk took, each singular closed enum's record of a number its enum
    // does not declare dropped, and each length that held one written again (17.9.8)
    private ref struct Rewrite(ReadOnlySpan<byte> bytes)
    {
        private readonly ReadOnlySpan<byte> _bytes = bytes;

        private int _at;

        // the records of a message, up to its end or through the end group that closes it
        public void Message(Shape shape, ((int End, int Group) Frame, ArrayBufferWriter<byte> Output) into)
        {
            var ((end, _), output) = into;

            while (_at < end)
            {
                var start = _at;
                var tag = Next();
                var tagEnd = _at;
                var field = shape.FieldOf((int)(tag >> FieldNumberShift));

                switch ((int)(tag & WireTypeMask))
                {
                    case EGroup:
                        output.Write(_bytes[start.._at]);

                        return;
                    case Varint:
                        var value = Next();

                        if (field?.Declared is { } declared && !declared.Contains(unchecked((int)value)))
                        {
                            continue;
                        }

                        break;
                    case I64:
                        _at += 8;
                        break;
                    case I32:
                        _at += 4;
                        break;
                    case Len:
                        var length = (int)Next();
                        var delimitedEnd = _at + length;

                        if (field?.Message is { } message)
                        {
                            var inner = new ArrayBufferWriter<byte>(Math.Max(length, 1));

                            Message(message, ((delimitedEnd, 0), inner));
                            output.Write(_bytes[start..tagEnd]);
                            WriteLength(output, inner.WrittenCount);
                            output.Write(inner.WrittenSpan);

                            continue;
                        }

                        _at = delimitedEnd;
                        break;
                    default:
                        // * a group: its tag, then its records through its end group
                        output.Write(_bytes[start..tagEnd]);
                        Message(field?.Message ?? Shape.Unknown, ((end, (int)(tag >> FieldNumberShift)), output));

                        continue;
                }

                output.Write(_bytes[start.._at]);
            }
        }

        // a length's varint
        private static void WriteLength(ArrayBufferWriter<byte> output, int length)
        {
            var size = CodedOutputStream.ComputeLengthSize(length);
            var span = output.GetSpan(size);
            var value = (uint)length;

            for (var index = 0; index < size; index += 1)
            {
                span[index] = (byte)(index == size - 1 ? value : (value & DigitMask) | ContinuationBit);
                value >>= DigitBits;
            }

            output.Advance(size);
        }

        // a varint the walk took already
        private ulong Next()
        {
            var value = 0UL;

            for (var shift = 0; ; shift += DigitBits)
            {
                var each = _bytes[_at++];

                value |= (ulong)(each & DigitMask) << shift;

                if ((each & ContinuationBit) == 0)
                {
                    return value;
                }
            }
        }
    }
}
