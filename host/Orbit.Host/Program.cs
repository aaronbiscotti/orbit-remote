using Orbit.Core;
using System;
using System.IO;
using System.ComponentModel;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace Orbit.Host;

// Headless entry point: the Windows service (--service), otherwise the takeover agent.
public static class Program
{
    public static void Main(string[] args)
    {
        if (args.Any(a => string.Equals(a, "--service", StringComparison.OrdinalIgnoreCase)))
        {
            NativeWindowsService.Run(RunSystemServiceLoopAsync);
            return;
        }
        // Orbit starts the agent as Orbit.Host.exe "<config>"; the service starts it with --session-agent "<config>".
        RunSessionAgentAsync(ResolveAgentConfigRoot(args)).GetAwaiter().GetResult();
    }

    private static string ResolveAgentConfigRoot(string[] args)
    {
        foreach (var arg in args)
        {
            if (arg.StartsWith("--", StringComparison.Ordinal)) continue;
            try
            {
                var full = Path.GetFullPath(arg.Trim('"'));
                if (full.EndsWith(".conf", StringComparison.OrdinalIgnoreCase))
                {
                    var dir = Path.GetDirectoryName(full);
                    if (!string.IsNullOrEmpty(dir)) return dir;
                }
                if (Directory.Exists(full)) return full;
            }
            catch { }
        }
        return Path.Combine(AppContext.BaseDirectory, "config");
    }

    private static async Task RunSessionAgentAsync(string configRoot)
    {
        SecureDesktopManager.ConfigureTakeoverPolicies();
        await using var server = new TakeoverServer(configRoot);
        server.Start();
        await Task.Delay(Timeout.Infinite);
    }

    private static async Task RunSystemServiceLoopAsync(CancellationToken ct)
    {
        var agentExe = Environment.ProcessPath ?? throw new InvalidOperationException("Missing service executable path.");
        var engineDir = AppContext.BaseDirectory;
        var configFile = Path.Combine(engineDir, "config", "sunshine.conf");

        while (!ct.IsCancellationRequested)
        {
            try
            {
                if (!WindowsHostProcess.FindIds(agentExe).Any(id => id != Environment.ProcessId))
                    SecureDesktopManager.SpawnSystemAgentInConsoleSession(agentExe, $"--session-agent \"{configFile}\"", engineDir);
            }
            catch (Win32Exception)
            {
                // A missing console during sign-in can temporarily prevent agent startup.
            }

            // Recover from sign-in or an agent exit without spinning while the console is unavailable.
            try { await Task.Delay(3000, ct); }
            catch (OperationCanceledException) { break; }
        }
    }
}
