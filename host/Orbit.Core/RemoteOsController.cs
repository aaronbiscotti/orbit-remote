using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace Orbit.Core;

public sealed record CommandOutput(int ExitCode, string Stdout, string Stderr, string WorkingDirectory);
public sealed record FileEntryItem(string Name, string Path, bool IsDirectory, long Size);
public sealed record DirectoryListing(string CurrentPath, string ParentPath, IReadOnlyList<FileEntryItem> Entries, string? Error = null);
public sealed record ProcessEntryItem(int Id, string Name, double MemoryMb, string WindowTitle);

public static class RemoteOsController
{
    public static async Task<CommandOutput> ExecuteCommandAsync(string command, string? workingDirectory = null, string shell = "powershell", int timeoutMs = 30000)
    {
        var cwd = !string.IsNullOrWhiteSpace(workingDirectory) && Directory.Exists(workingDirectory)
            ? Path.GetFullPath(workingDirectory)
            : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (string.IsNullOrWhiteSpace(cwd) || !Directory.Exists(cwd))
            cwd = Path.GetPathRoot(Environment.SystemDirectory) ?? @"C:\";

        var useCmd = string.Equals(shell, "cmd", StringComparison.OrdinalIgnoreCase);
        var psi = new ProcessStartInfo
        {
            WorkingDirectory = cwd,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        if (useCmd)
        {
            psi.FileName = "cmd.exe";
            psi.ArgumentList.Add("/c");
            psi.ArgumentList.Add(command);
        }
        else
        {
            var psExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
            if (!File.Exists(psExe)) psExe = "powershell.exe";
            var wrapped = $"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Set-Location -LiteralPath '{cwd.Replace("'", "''")}'; {command}; Write-Output \"`n__ORBIT_CWD__=$((Get-Location).Path)\"";
            var encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(wrapped));
            psi.FileName = psExe;
            psi.Arguments = $"-NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand {encoded}";
        }

        try
        {
            using var proc = Process.Start(psi);
            if (proc == null) return new CommandOutput(-1, "", "Failed to start shell process.", cwd);

            using var cts = new CancellationTokenSource(timeoutMs);
            var stdoutTask = proc.StandardOutput.ReadToEndAsync(cts.Token);
            var stderrTask = proc.StandardError.ReadToEndAsync(cts.Token);

            try
            {
                await proc.WaitForExitAsync(cts.Token);
            }
            catch (OperationCanceledException)
            {
                try { proc.Kill(entireProcessTree: true); } catch { }
                return new CommandOutput(-1, await SafeAwait(stdoutTask), "Command timed out.", cwd);
            }

            var stdout = await SafeAwait(stdoutTask);
            var stderr = await SafeAwait(stderrTask);

            var marker = "\n__ORBIT_CWD__=";
            var idx = stdout.LastIndexOf(marker, StringComparison.Ordinal);
            if (!useCmd && idx >= 0)
            {
                var after = stdout[(idx + marker.Length)..].Trim();
                if (Directory.Exists(after)) cwd = after;
                stdout = stdout[..idx].TrimEnd('\r', '\n');
            }

            return new CommandOutput(proc.ExitCode, stdout, stderr, cwd);
        }
        catch (Exception ex)
        {
            return new CommandOutput(-1, "", ex.Message, cwd);
        }
    }

    private static async Task<string> SafeAwait(Task<string> task)
    {
        try { return await task; } catch (OperationCanceledException) { return ""; }
    }

    public static DirectoryListing ListDirectory(string? requestedPath)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(requestedPath) || requestedPath == "/" || requestedPath == "drives")
            {
                var drives = DriveInfo.GetDrives()
                    .Where(d => d.IsReady)
                    .Select(d => new FileEntryItem(
                        $"{d.Name.TrimEnd('\\')} ({ (string.IsNullOrWhiteSpace(d.VolumeLabel) ? d.DriveType.ToString() : d.VolumeLabel) })",
                        d.RootDirectory.FullName,
                        true,
                        d.TotalSize))
                    .ToArray();
                return new DirectoryListing("", "", drives);
            }

            var full = Path.GetFullPath(requestedPath);
            if (!Directory.Exists(full))
                return new DirectoryListing(full, Path.GetDirectoryName(full) ?? "", Array.Empty<FileEntryItem>(), "Directory does not exist.");

            var info = new DirectoryInfo(full);
            var items = new List<FileEntryItem>();

            foreach (var entry in info.EnumerateFileSystemInfos()
                .OrderBy(item => item is FileInfo)
                .ThenBy(item => item.Name, StringComparer.OrdinalIgnoreCase))
            {
                try
                {
                    items.Add(new FileEntryItem(entry.Name, entry.FullName, entry is DirectoryInfo,
                        entry is FileInfo file ? file.Length : 0));
                }
                catch (IOException) { } // An entry can disappear between enumeration and reading its size.
                catch (UnauthorizedAccessException) { }
            }

            var parent = info.Parent?.FullName ?? "drives";
            return new DirectoryListing(info.FullName, parent, items);
        }
        catch (Exception ex)
        {
            return new DirectoryListing(requestedPath ?? "", "drives", Array.Empty<FileEntryItem>(), ex.Message);
        }
    }

    public static byte[] ReadFileBytes(string path)
    {
        // Check the open file so the bytes sent cannot outgrow the receiver's frame budget.
        using var file = File.OpenRead(path);
        if (file.Length > TakeoverFraming.MaxBinaryBytes)
            throw new InvalidOperationException($"File exceeds {TakeoverFraming.MaxBinaryBytes / (1024 * 1024)} MiB transfer limit.");
        var bytes = new byte[(int)file.Length];
        file.ReadExactly(bytes);
        return bytes;
    }

    // Place the complete file in one rename. Only the host's own state can replace a previous version.
    internal static void WriteFileBytes(string path, byte[] content, bool overwrite)
    {
        var full = Path.GetFullPath(path);
        var dir = Path.GetDirectoryName(full) ?? throw new IOException("Choose a destination file.");
        var temp = Path.Combine(dir, Path.GetRandomFileName());
        try
        {
            File.WriteAllBytes(temp, content);
            File.Move(temp, full, overwrite);
        }
        finally { File.Delete(temp); }
    }

    public static IReadOnlyList<ProcessEntryItem> ListProcesses()
    {
        var list = new List<ProcessEntryItem>();
        foreach (var proc in Process.GetProcesses())
        {
            using (proc)
            {
                try
                {
                    var memMb = Math.Round(proc.WorkingSet64 / (1024.0 * 1024.0), 1);
                    var title = "";
                    try { title = proc.MainWindowTitle ?? ""; } catch { }
                    list.Add(new ProcessEntryItem(proc.Id, proc.ProcessName, memMb, title));
                }
                catch { }
            }
        }
        return list.OrderByDescending(p => p.MemoryMb).ToArray();
    }

    public static async Task<bool> KillProcessAsync(int pid, CancellationToken ct)
    {
        try
        {
            using var proc = Process.GetProcessById(pid);
            proc.Kill(entireProcessTree: true);
            await proc.WaitForExitAsync(ct);
            return true;
        }
        catch { return false; }
    }

    public static bool ExecutePowerAction(string action)
    {
        if (!OperatingSystem.IsWindows()) return false;
        switch (action.ToLowerInvariant())
        {
            case "lock":
                return LockWorkStation();
            case "restart":
                using (Process.Start(new ProcessStartInfo("shutdown.exe", "/r /t 3") { CreateNoWindow = true, UseShellExecute = false }))
                    return true;
            default:
                return false;
        }
    }

    public static void SetClipboardText(string text)
    {
        if (!OperatingSystem.IsWindows() || string.IsNullOrEmpty(text)) return;
        var thread = new Thread(() =>
        {
            try { Clipboard.SetText(text); } catch { }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join(1500);
    }

    [DllImport("user32.dll")]
    private static extern bool LockWorkStation();
}
