namespace Bead.Tests;

/// <summary>
/// <see cref="EnvelopeCodec"/>'s prefix and header, read and written: every vector of
/// <c>headers</c>, <c>reads</c>, <c>prefixes</c>, <c>prefixRefusals</c> and <c>headerRefusals</c>,
/// then what a writer refuses, which no vector holds.
/// </summary>
public sealed class EnvelopeCodecHeaderTests
{
    // constants

    private static readonly SessionToken Token = SessionToken.Parse("AAECAwQFBgcICQoLDA0ODw");

    // what a writer refuses of a header's fields, and the words it refuses each with: one out of its
    // range, named, a flag its header does not hold together with
    private static readonly Dictionary<string, (IEnvelopeHeader Header, string Words)> Unwritable = new()
    {
        ["a call id of 0"] = (new ResultHeader { CallId = 0 }, "callId is an integer from 1 to 4294967295, got 0"),
        ["a service id of 0"] =
            (new RequestHeader { CallId = 3, ServiceId = 0, ProcedureId = 1 }, "serviceId is an integer from 1 to 65535, got 0"),
        ["a procedure id of 0"] =
            (new RequestHeader { CallId = 3, ServiceId = 2, ProcedureId = 0 }, "procedureId is an integer from 1 to 65535, got 0"),
        ["a destination id of 0"] =
            (new RequestHeader { CallId = 3, ServiceId = 2, ProcedureId = 1, DestinationId = 0 }, "destinationId is an integer from 1 to 4294967295, got 0"),
        ["a request paced that opens no subscription"] =
            (new RequestHeader { CallId = 3, ServiceId = 2, ProcedureId = 1, Paced = true }, "a 0x10 header paces nothing: a request that opens a subscription does, or a credit"),
        ["a negative offset"] =
            (new ChunkHeader { CallId = 7, Offset = -1, IsLast = true }, "offset is a whole number from 0 to 2⁵³ − 1, got -1"),
        ["an offset of 2^53"] =
            (new ChunkHeader { CallId = 7, Offset = 1L << 53, IsLast = true }, "offset is a whole number from 0 to 2⁵³ − 1, got 9007199254740992"),
        ["a negative end"] = (new CreditHeader { CallId = 7, CreditEnd = -1 }, "creditEnd is a whole number from 0 to 2⁵³ − 1, got -1"),
        ["an end of 2^53"] =
            (new CreditHeader { CallId = 7, CreditEnd = 1L << 53 }, "creditEnd is a whole number from 0 to 2⁵³ − 1, got 9007199254740992"),
        ["a total of 2^53"] =
            (new ResultHeader { CallId = 3, Total = 1L << 53 }, "total is a whole number from 0 to 2⁵³ − 1, got 9007199254740992"),
        ["a negative total"] =
            (new RequestHeader { CallId = 3, ServiceId = 2, ProcedureId = 1, Total = -1 }, "total is a whole number from 0 to 2⁵³ − 1, got -1"),
    };

    // what a writer refuses of a credential, and sizing alike: a scheme its kind does not take, or
    // what its scheme does not hold, a header past 1,020 bytes among it
    private static readonly Dictionary<string, IEnvelopeHeader> UnwritableCredentials = new()
    {
        ["an OPAQUE token of 16 zero bytes on a request"] =
            new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1, Credential = Credential.Opaque(default) },
        ["an OPAQUE token of 16 zero bytes on a result"] =
            new ResultHeader { CallId = 2, Credential = Credential.Opaque(default) },
        ["NONE on a request"] =
            new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1, Credential = Credential.None },
        ["a JWT on a result"] = new ResultHeader { CallId = 2, Credential = Credential.Jwt("a") },
        ["ELSEWHERE on a failure"] = new FailureHeader { CallId = 2, Credential = Credential.Elsewhere() },
        ["a scheme to come on a result"] =
            new ResultHeader { CallId = 2, Credential = Credential.Of((CredentialScheme)4, []) },
        ["a JWT of no character"] =
            new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1, Credential = Credential.Jwt("") },
        ["a JWT of its scheme alone"] =
            new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1, Credential = Credential.SchemeOf(CredentialScheme.Jwt) },
        ["a JWT of a character past U+00FF"] =
            new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1, Credential = Credential.Jwt("aĀ") },
        ["a JWT of 1,005 characters"] =
            new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1, Credential = Credential.Jwt(new string('a', 1_005)) },
    };

    // definition

    [Fact]
    public void An_opaque_header_keeps_its_scheme_without_a_token_and_redacts_idempotently()
    {
        var token = SessionToken.Parse("BwcHBwcHBwcHBwcHBwcHBw");
        var credential = Credential.Opaque(token);
        IEnvelopeHeader[] headers =
        [
            new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1, Credential = credential },
            new ResultHeader { CallId = 2, Credential = credential },
            new FailureHeader { CallId = 3, Credential = credential },
        ];

        foreach (var header in headers)
        {
            var redacted = RouterCore.Redact(header);
            var kept = redacted switch
            {
                RequestHeader request => request.Credential,
                ResultHeader result => result.Credential,
                FailureHeader failure => failure.Credential,
                _ => throw new InvalidOperationException("a header with a credential"),
            };

            Assert.Equal(CredentialScheme.Opaque, kept?.Scheme);
            Assert.Null(kept?.SessionToken);
            Assert.Equal(redacted, RouterCore.Redact(redacted));
            Assert.Equal(header.CallId, redacted.CallId);
            Assert.Equal(header.Kind, redacted.Kind);
            Assert.Equal(credential, header switch
            {
                RequestHeader request => request.Credential,
                ResultHeader result => result.Credential,
                FailureHeader failure => failure.Credential,
                _ => throw new InvalidOperationException("a header with a credential"),
            });
            Assert.DoesNotContain(token.ToString(), redacted.ToString(), StringComparison.Ordinal);
        }
    }

    [Fact]
    public void A_wire_opaque_credential_reads_with_its_token_and_never_as_a_redacted_value()
    {
        var credential = Credential.Opaque(SessionToken.Parse("CQkJCQkJCQkJCQkJCQkJCQ"));
        IEnvelopeHeader[] headers =
        [
            new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1, Credential = credential },
            new ResultHeader { CallId = 2, Credential = credential },
            new FailureHeader { CallId = 3, Credential = credential },
        ];

        foreach (var header in headers)
        {
            var bytes = new byte[EnvelopeCodec.HeaderBytesOf(header)];

            EnvelopeCodec.WriteHeader(header, bytes);

            var read = EnvelopeCodec.ReadHeader(bytes, RouterSide.Server);

            Assert.NotNull(read);
            Assert.Equal(header, read.Value.Header);
            Assert.Equal(credential, read.Value.Header switch
            {
                RequestHeader request => request.Credential,
                ResultHeader result => result.Credential,
                FailureHeader failure => failure.Credential,
                _ => throw new InvalidOperationException("a header with a credential"),
            });
        }

        var refused = Assert.Throws<FailureException>(() =>
        {
            EnvelopeCodec.ReadHeader(Vectors.FromHexadecimal("A1 11 08 03 00 00 00 02 00 01 00 00"), RouterSide.Client);
        });

        Assert.Equal((ushort)ProtocolCode.EnvelopeMalformed, refused.Code);
        Assert.Equal("an OPAQUE token is 16 bytes, not 0", refused.Detail);
    }

    [Fact]
    public void Read_an_envelope_where_a_pooled_buffer_holds_it_at_its_own_offset()
    {
        var request = Vectors.FromHexadecimal("A1 10 00 03 00 00 00 03 00 02 00 01 68 69");
        var pool = new byte[request.Length + 5];

        request.CopyTo(pool, 3);

        var slice = pool.AsMemory(3, request.Length);
        var read = EnvelopeCodec.ReadEnvelope(slice.Span, new EnvelopeReadOptions { Side = RouterSide.Server, MaximumEnvelopeBytes = 64 });

        Assert.NotNull(read);
        Assert.Equal(new RequestHeader { CallId = 3, ServiceId = 2, ProcedureId = 1 }, read.Header);
        Assert.Equal(new byte[] { 0x68, 0x69 }, read.Payload.ToArray());
    }

    [Fact]
    public void Writes_no_destination_block_for_a_destination_left_undefined()
    {
        var header = new RequestHeader { CallId = 1, ServiceId = 2, ProcedureId = 1 };
        var bytes = new byte[12];

        Assert.Equal(12, EnvelopeCodec.HeaderBytesOf(header));
        Assert.Equal(12, EnvelopeCodec.WriteHeader(header, bytes));
        Assert.Equal(Vectors.FromHexadecimal("A1 10 00 03 00 00 00 01 00 02 00 01"), bytes);
    }

    /// <summary>The names of every vector of the <c>headers</c> group.</summary>
    public static TheoryData<string> Headers { get; } = Vectors.NamesOf("headers");

    /// <summary>The names of every vector of the <c>reads</c> group.</summary>
    public static TheoryData<string> Reads { get; } = Vectors.NamesOf("reads");

    /// <summary>The names of every vector of the <c>prefixes</c> group.</summary>
    public static TheoryData<string> Prefixes { get; } = Vectors.NamesOf("prefixes");

    /// <summary>The names of every vector of the <c>prefixRefusals</c> group.</summary>
    public static TheoryData<string> PrefixRefusals { get; } = Vectors.NamesOf("prefixRefusals");

    /// <summary>The names of every vector of the <c>headerRefusals</c> group.</summary>
    public static TheoryData<string> HeaderRefusals { get; } = Vectors.NamesOf("headerRefusals");

    /// <summary>The names of the headers a writer refuses for a field.</summary>
    public static TheoryData<string> UnwritableNames { get; } = new(Unwritable.Keys);

    /// <summary>The names of the headers a writer refuses for their credential.</summary>
    public static TheoryData<string> UnwritableCredentialNames { get; } = new(UnwritableCredentials.Keys);

    [Theory]
    [MemberData(nameof(Headers))]
    public void Reads_a_header_and_writes_it_back(string name)
    {
        var vector = Vectors.Of("headers", name);
        var bytes = Vectors.BytesOf(vector, "bytes");
        var expected = Vectors.HeaderOf(vector.GetProperty("header"));
        var written = new byte[bytes.Length];

        Assert.Equal((expected, bytes.Length), EnvelopeCodec.ReadHeader(bytes, RouterSide.Server));
        Assert.Equal(bytes.Length, EnvelopeCodec.HeaderBytesOf(expected));
        Assert.Equal(bytes.Length, EnvelopeCodec.WriteHeader(expected, written));
        Assert.Equal(bytes, written);
    }

    [Theory]
    [MemberData(nameof(Reads))]
    public void Reads_what_a_writer_need_not_write(string name)
    {
        var vector = Vectors.Of("reads", name);
        var bytes = Vectors.BytesOf(vector, "bytes");
        var read = EnvelopeCodec.ReadHeader(bytes, Vectors.SideOf(vector));
        var header = vector.GetProperty("header");

        if (header.ValueKind == System.Text.Json.JsonValueKind.Null)
        {
            Assert.Null(read);
        }
        else
        {
            var expected = Vectors.HeaderOf(header);

            // * the bytes the header took as it was read, which a writer may write fewer of
            Assert.Equal((expected, bytes.Length), read);
        }
    }

    [Theory]
    [MemberData(nameof(Prefixes))]
    public void Reads_the_prefix_of_any_layout(string name)
    {
        var vector = Vectors.Of("prefixes", name);
        var prefix = vector.GetProperty("prefix");

        Assert.Equal(
            new EnvelopePrefix(
                prefix.GetProperty("callId").GetUInt32(),
                prefix.GetProperty("kind").GetByte(),
                prefix.GetProperty("layout").GetByte()),
            EnvelopeCodec.ReadPrefix(Vectors.BytesOf(vector, "bytes"), RouterSide.Client));
    }

    [Theory]
    [MemberData(nameof(PrefixRefusals))]
    public void Refuses_a_prefix(string name)
    {
        var vector = Vectors.Of("prefixRefusals", name);
        var bytes = Vectors.BytesOf(vector, "bytes");
        var failure = Assert.Throws<FailureException>(() =>
        {
            EnvelopeCodec.ReadPrefix(bytes, RouterSide.Client);
        });

        Assert.Equal(vector.GetProperty("code").GetUInt16(), failure.Code);
        Assert.Equal(RouterSide.Client, failure.Side);
    }

    [Theory]
    [MemberData(nameof(PrefixRefusals))]
    [MemberData(nameof(HeaderRefusals))]
    public void Refuses_a_header(string name)
    {
        var group = PrefixRefusals.Any((row) =>
        {
            return row.Data == name;
        })
            ? "prefixRefusals"
            : "headerRefusals";
        var vector = Vectors.Of(group, name);
        var bytes = Vectors.BytesOf(vector, "bytes");
        var failure = Assert.Throws<FailureException>(() =>
        {
            EnvelopeCodec.ReadHeader(bytes, RouterSide.Server);
        });

        Assert.Equal(vector.GetProperty("code").GetUInt16(), failure.Code);
        Assert.Equal(FailureScope.Protocol, failure.Scope);
        Assert.Equal(FailureOrigin.Local, failure.Origin);
        Assert.Equal(RouterSide.Server, failure.Side);

        if (vector.TryGetProperty("detail", out var detail))
        {
            Assert.Equal(detail.GetString(), failure.Detail);
        }
    }

    [Fact]
    public void Raises_its_failures_as_the_side_of_the_table_it_is_given()
    {
        var bytes = Vectors.FromHexadecimal("A1 11 00 02  00 00 00 00");
        var failure = Assert.Throws<FailureException>(() =>
        {
            EnvelopeCodec.ReadHeader(bytes, RouterSide.Client);
        });

        Assert.Equal((FailureOrigin.Local, RouterSide.Client), (failure.Origin, failure.Side));
    }

    [Fact]
    public void Size_each_header_by_its_kind_and_its_blocks()
    {
        var request = new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1 };
        var result = new ResultHeader { CallId = 2 };

        Assert.Equal(
            [12, 16, 32, 36, 24, 16],
            new IEnvelopeHeader[]
            {
                request,
                request with { DestinationId = 1 },
                request with { Credential = Token },
                request with { Credential = Token, DestinationId = 1 },
                request with { Credential = Credential.Jwt("a.b.c") },
                request with { Credential = Credential.Elsewhere() },
            }.Select(EnvelopeCodec.HeaderBytesOf));
        Assert.Equal(
            [8, 28, 16, 20],
            new IEnvelopeHeader[]
            {
                result,
                result with { Credential = Token },
                result with { Total = 4_096 },
                result with { Credential = Credential.None, Total = 4_096 },
            }.Select(EnvelopeCodec.HeaderBytesOf));
        Assert.Equal(8, EnvelopeCodec.HeaderBytesOf(new NotificationHeader { CallId = 1 }));
        Assert.Equal(8, EnvelopeCodec.HeaderBytesOf(new CancelHeader { CallId = 1 }));
    }

    [Fact]
    public void Write_big_endian_and_read_every_call_id_unsigned()
    {
        var bytes = new byte[8];

        EnvelopeCodec.WriteHeader(new ResultHeader { CallId = 0x01020304 }, bytes);

        Assert.Equal(Vectors.FromHexadecimal("A1 11 00 02  01 02 03 04"), bytes);

        foreach (var callId in new[] { 1u << 31, uint.MaxValue, (1u << 31) + 1 })
        {
            EnvelopeCodec.WriteHeader(new ResultHeader { CallId = callId }, bytes);

            Assert.Equal(callId, EnvelopeCodec.ReadHeader(bytes, RouterSide.Server)?.Header.CallId);
        }
    }

    [Fact]
    public void Carries_a_64_bit_field_whole_its_high_word_first_from_0_to_2_53_1()
    {
        foreach (var creditEnd in new[] { 0L, 1L << 31, (1L << 32) - 1, 1L << 32, (1L << 32) + 1, (1L << 53) - 1 })
        {
            IEnvelopeHeader header = new CreditHeader { CallId = 1, CreditEnd = creditEnd };
            var written = new byte[16];

            EnvelopeCodec.WriteHeader(header, written);

            Assert.Equal(header, EnvelopeCodec.ReadHeader(written, RouterSide.Server)?.Header);
        }

        var bytes = new byte[16];

        EnvelopeCodec.WriteHeader(new CreditHeader { CallId = 1, CreditEnd = (1L << 32) + 5 }, bytes);

        Assert.Equal(Vectors.FromHexadecimal("00 00 00 01 00 00 00 05"), bytes[8..]);
    }

    // spec 4.10
    [Theory]
    [MemberData(nameof(UnwritableNames))]
    public void Refuses_to_write_a_header_and_writes_nothing(string name)
    {
        // room for any header, so what is refused is the header, never the room
        var written = new byte[1_024];
        var (header, words) = Unwritable[name];
        var refusal = Assert.ThrowsAny<ArgumentException>(() =>
        {
            EnvelopeCodec.WriteHeader(header, written);
        });

        Assert.StartsWith(words, refusal.Message, StringComparison.Ordinal);
        Assert.All(written, (value) =>
        {
            Assert.Equal(0, value);
        });
    }

    // a platform's shape: what the TypeScript twin refuses besides, given by a caller without types,
    // no value here holds. A token that is no session token's 16 bytes: SessionToken.Parse refuses
    // it. Bytes beside ELSEWHERE: Credential.Of refuses a scheme from 0 to 3, its init accessors
    // private. A scheme to come without its bytes: a ReadOnlyMemory<byte> is empty at the least, and
    // empty is a scheme to come's. A scheme past 65535, or no integer: CredentialScheme is a ushort.
    // No credential at all, null: a Credential? of null is no block, the TypeScript side's undefined
    // spec 4.10
    [Theory]
    [MemberData(nameof(UnwritableCredentialNames))]
    public void Refuses_a_credential_its_kind_does_not_take_or_its_scheme_does_not_hold(string name)
    {
        // room for any header, so what is refused is the header, never the room
        var written = new byte[1_024];
        var header = UnwritableCredentials[name];

        Assert.Throws<ArgumentException>(() =>
        {
            EnvelopeCodec.WriteHeader(header, written);
        });
        Assert.Throws<ArgumentException>(() =>
        {
            EnvelopeCodec.HeaderBytesOf(header);
        });
        Assert.All(written, (value) =>
        {
            Assert.Equal(0, value);
        });
    }

    [Fact]
    public void Refuses_to_write_past_the_bytes_it_is_given()
    {
        var header = new RequestHeader { CallId = 3, ServiceId = 2, ProcedureId = 1, Credential = Token };

        Assert.Throws<ArgumentException>(() =>
        {
            EnvelopeCodec.WriteHeader(header, new byte[31]);
        });
    }

    [Fact]
    public void Writes_a_session_announced_as_the_token_it_was_given()
    {
        var written = new byte[28];

        EnvelopeCodec.WriteHeader(new FailureHeader { CallId = 3, Credential = Token }, written);

        Assert.Equal(
            Vectors.FromHexadecimal("A1 12 08 07  00 00 00 03  00 01 00 10  00 01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F"),
            written);
    }

    [Fact]
    public void Reads_a_jwt_byte_0xe9_as_u_00e9_and_writes_it_back_as_the_same_byte()
    {
        var bytes = Vectors.FromHexadecimal("A1 10 08 05  00 00 00 03  00 02 00 01  00 02 00 01  E9 00 00 00");
        IEnvelopeHeader header = new RequestHeader { CallId = 3, ServiceId = 2, ProcedureId = 1, Credential = Credential.Jwt("é") };
        var written = new byte[bytes.Length];

        Assert.Equal((header, bytes.Length), EnvelopeCodec.ReadHeader(bytes, RouterSide.Server));
        Assert.Equal(bytes.Length, EnvelopeCodec.WriteHeader(header, written));
        Assert.Equal(bytes, written);
    }

    [Fact]
    public void Writes_the_padding_over_whatever_the_bytes_held()
    {
        var written = Enumerable.Repeat((byte)0xFF, 20).ToArray();

        EnvelopeCodec.WriteHeader(
            new RequestHeader { CallId = 3, ServiceId = 2, ProcedureId = 1, Credential = Credential.Jwt("a") },
            written);

        Assert.Equal(
            Vectors.FromHexadecimal("A1 10 08 05  00 00 00 03  00 02 00 01  00 02 00 01  61 00 00 00"),
            written);
    }

    // spec 4.4, 5.2: a block whose padding is not zero is refused for its scheme or its length
    // first, as the other sides refuse it
    [Fact]
    public void Refuses_a_credential_for_its_scheme_or_its_length_before_its_padding()
    {
        string RefusalOf(string hexadecimal)
        {
            return Assert.Throws<FailureException>(() =>
            {
                EnvelopeCodec.ReadHeader(Vectors.FromHexadecimal(hexadecimal), RouterSide.Server);
            }).Detail;
        }

        Assert.Equal(
            "an answer announces OPAQUE or NONE, not JWT",
            RefusalOf("A1 11 08 04  00 00 00 03  00 02 00 01  61  00 00 01"));
        Assert.Equal(
            "an OPAQUE token is 16 bytes, not 15",
            RefusalOf("A1 10 08 08  00 00 00 03  00 02 00 01  00 01 00 0F  01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F  01"));
    }

    // spec 4.10
    [Fact]
    public void Refuses_a_header_of_no_kind_it_writes()
    {
        Assert.Throws<ArgumentException>(() =>
        {
            EnvelopeCodec.HeaderBytesOf(new Stranger());
        });
    }

    // a header of no kind this layout writes, which only a caller outside the assembly makes
    private sealed class Stranger : IEnvelopeHeader
    {
        public uint CallId
        {
            get
            {
                return 3;
            }
        }

        public EnvelopeKind Kind
        {
            get
            {
                return (EnvelopeKind)0x17;
            }
        }
    }
    [Fact]
    public void Refuses_a_field_out_of_its_range_naming_it_before_writing_anything()
    {
        foreach (var name in new[] { "a call id of 0", "a service id of 0", "a procedure id of 0", "a destination id of 0" })
        {
            var (header, words) = Unwritable[name];
            var written = Enumerable.Repeat((byte)0x55, 1_024).ToArray();
            var refused = Assert.ThrowsAny<ArgumentException>(() =>
            {
                EnvelopeCodec.WriteHeader(header, written);
            });

            Assert.StartsWith(words, refused.Message, StringComparison.Ordinal);
            Assert.All(written, (value) =>
            {
                Assert.Equal(0x55, value);
            });
        }

        var request = new RequestHeader { CallId = 1, ServiceId = 0x1000, ProcedureId = 0x1000 };
        var bytes = new byte[16];

        EnvelopeCodec.WriteHeader(request, bytes);
        Assert.Equal(new byte[] { 0x10, 0, 0x10, 0 }, bytes[8..12]);
        EnvelopeCodec.WriteHeader(request with { CallId = uint.MaxValue, ServiceId = ushort.MaxValue, ProcedureId = ushort.MaxValue, DestinationId = uint.MaxValue }, bytes);
        Assert.Equal(Vectors.FromHexadecimal("A1 10 02 04 FF FF FF FF FF FF FF FF FF FF FF FF"), bytes);
        EnvelopeCodec.WriteHeader(request with { CallId = 1u << 31, ServiceId = 1, ProcedureId = 1, DestinationId = 1u << 31 }, bytes);
        Assert.Equal(Vectors.FromHexadecimal("A1 10 02 04 80 00 00 00 00 01 00 01 80 00 00 00"), bytes);
    }

    [Fact]
    public void Refuses_an_offset_an_end_or_a_total_that_is_not_a_whole_number_from_0_to_2_53_1()
    {
        foreach (var value in new[] { 1L << 53, long.MaxValue })
        {
            (IEnvelopeHeader Header, string Field)[] headers =
            [
                (new ChunkHeader { CallId = 1, Offset = value, IsLast = true }, "offset"),
                (new CreditHeader { CallId = 1, CreditEnd = value }, "creditEnd"),
                (new ResultHeader { CallId = 1, Total = value }, "total"),
            ];

            foreach (var (header, field) in headers)
            {
                var written = Enumerable.Repeat((byte)0x55, 1_024).ToArray();
                var refused = Assert.ThrowsAny<ArgumentException>(() =>
                {
                    EnvelopeCodec.WriteHeader(header, written);
                });

                Assert.StartsWith($"{field} is a whole number from 0 to 2⁵³ − 1, got {value}", refused.Message, StringComparison.Ordinal);
                Assert.All(written, (octet) =>
                {
                    Assert.Equal(0x55, octet);
                });
            }
        }
    }

}
