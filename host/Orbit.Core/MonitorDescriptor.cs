using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace Orbit.Core;

// Keep the Windows display indices stable for the Mac's saved Sunshine monitor map.
public sealed record MonitorDescriptor(int Index, string Name, int Width, int Height, int Left, int Top, bool Primary)
{
    private const int SM_CXSCREEN = 0;
    private const int SM_CYSCREEN = 1;

    public static IReadOnlyList<MonitorDescriptor> GetMonitors()
    {
        try
        {
            var screens = Screen.AllScreens;
            if (screens.Length > 0)
            {
                return screens.Select((s, i) => new MonitorDescriptor(
                    i,
                    $"Display {i + 1}",
                    s.Bounds.Width,
                    s.Bounds.Height,
                    s.Bounds.Left,
                    s.Bounds.Top,
                    s.Primary)).ToArray();
            }
        }
        catch { }

        var w = Math.Max(GetSystemMetrics(SM_CXSCREEN), 1280);
        var h = Math.Max(GetSystemMetrics(SM_CYSCREEN), 720);
        return new[] { new MonitorDescriptor(0, "Display 1", w, h, 0, 0, true) };
    }

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);
}
