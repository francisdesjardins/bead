using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace Bead;

/// <summary>A client's IP address in the one form of spec 15.12.</summary>
internal static class IpAddressText
{
    /// <summary>Reads a bare RFC 3986 IP address. A value outside that grammar gives none.</summary>
    public static string? Read(string text)
    {
        if (HostsAndOrigins.IsIPv4Address(text))
        {
            return text;
        }

        return HostsAndOrigins.IsIPv6Address(text) ? Format(IPAddress.Parse(text)) : null;
    }

    /// <summary>
    /// Writes an IPv4-mapped address as IPv4, and other IPv6 addresses as RFC 5952 §4 recommends,
    /// in hexadecimal throughout and with no zone.
    /// </summary>
    public static string Format(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6)
        {
            address = address.MapToIPv4();
        }

        return address.AddressFamily == AddressFamily.InterNetwork ? address.ToString() : IPv6TextOf(address);
    }

    // an IPv6 address as RFC 5952 §4 writes it: each group in lower-case hexadecimal without its
    // leading zeros, the longest run of two zero groups or more, the first of equals, as "::"
    private static string IPv6TextOf(IPAddress address)
    {
        var bytes = address.GetAddressBytes();
        var groups = new int[8];

        for (var index = 0; index < groups.Length; index += 1)
        {
            groups[index] = (bytes[2 * index] << 8) | bytes[(2 * index) + 1];
        }

        var (runStart, runLength) = (-1, 0);

        for (var index = 0; index < groups.Length; index += 1)
        {
            var length = 0;

            while (index + length < groups.Length && groups[index + length] == 0)
            {
                length += 1;
            }

            if (length > runLength && length > 1)
            {
                (runStart, runLength) = (index, length);
            }

            index += length;
        }

        var text = new StringBuilder();

        for (var index = 0; index < groups.Length; index += 1)
        {
            if (index == runStart)
            {
                text.Append("::");
                index += runLength - 1;

                continue;
            }

            if (text.Length > 0 && text[^1] != ':')
            {
                text.Append(':');
            }

            text.Append(groups[index].ToString("x", CultureInfo.InvariantCulture));
        }

        return text.ToString();
    }
}
