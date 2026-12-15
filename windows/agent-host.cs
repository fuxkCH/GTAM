using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;

// The interactive logon task needs a GUI entry point so Windows never opens a console.
internal static class AgentHost
{
    private static string Quote(string value)
    {
        // Windows paths cannot contain quotes. Double trailing backslashes before the closing quote.
        int trailing = value.Length - value.TrimEnd('\\').Length;
        return "\"" + value + new string('\\', trailing) + "\"";
    }

    private static int Main(string[] args)
    {
        if ((args.Length != 6 && args.Length != 8) ||
            !String.Equals(Path.GetFileName(args[0]), "node.exe", StringComparison.OrdinalIgnoreCase) ||
            !String.Equals(Path.GetFileName(args[1]), "gtam-agent.cjs", StringComparison.OrdinalIgnoreCase) ||
            args[2] != "--data-root" || args[4] != "--config-file" ||
            (args.Length == 8 && args[6] != "--entry-directory")) return 1;

        var start = new ProcessStartInfo(args[0]) {
            UseShellExecute = false,
            CreateNoWindow = true,
            Arguments = String.Join(" ", args.Skip(1).Select(Quote))
        };
        try
        {
            using (var agent = Process.Start(start))
            {
                // Task Scheduler tracks this process and retries failed Agent runs.
                agent.WaitForExit();
                return agent.ExitCode;
            }
        }
        catch (Win32Exception error) { return error.NativeErrorCode; }
    }
}
