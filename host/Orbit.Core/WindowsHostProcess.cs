using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace Orbit.Core;

public static class WindowsHostProcess
{
    public static IReadOnlyList<int> FindIds(string executable)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException();
        var expected = Path.GetFullPath(executable);
        var result = new List<int>();
        foreach (var process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(expected))) {
            using (process) {
                // MainModule enumeration requires more access and fails across elevation levels.
                var handle = OpenProcess(0x1000, false, process.Id);
                if (handle == IntPtr.Zero) continue;
                try {
                    var path = new StringBuilder(32768);
                    var size = path.Capacity;
                    if (!QueryFullProcessImageName(handle, 0, path, ref size) ||
                        !string.Equals(Path.GetFullPath(path.ToString()), expected, StringComparison.OrdinalIgnoreCase)) continue;
                    result.Add(process.Id);
                } finally { CloseHandle(handle); }
            }
        }
        return result;
    }

    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, int id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int size);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
}
