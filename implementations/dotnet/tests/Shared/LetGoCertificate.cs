using System.Security.Cryptography.X509Certificates;

namespace Bead.Tests;

/// <summary>Reads whether a certificate is let go of, while another thread may be doing it.</summary>
internal static class LetGoCertificate
{
    /// <summary>Whether <paramref name="certificate"/> is disposed of, its key with it.</summary>
    public static bool Is(X509Certificate2 certificate)
    {
        try
        {
            return certificate.Handle == IntPtr.Zero;
        }
        catch (NullReferenceException)
        {
            // ! the platform's getter throws this when the dispose comes in the middle of its read
            return false;
        }
    }
}
