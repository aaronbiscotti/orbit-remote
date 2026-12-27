# Orbit

## Two monitors on a Mac

Choose **Settings → Open stream in → Two Mac Spaces** in Orbit on your Mac. The choice applies on the next stream. It leaves an existing Moonlight session alone. Keep the current setting if you want a single Moonlight window.

Orbit opens Monitor 2 first so it can finish on Monitor 1 without switching back. Your usual Mac desktop stays available. Use a horizontal trackpad swipe or **Control + ← / →** to change Spaces. macOS controls the order of Spaces. Use Mission Control to rearrange them if necessary.

| While using Orbit | Result |
| --- | --- |
| Option + 1 or Option + 2 | Focus a monitor directly, without Karabiner |
| Move to the top edge and open **Monitors** | Choose a display, return to Orbit, toggle full screen or close both monitors |
| Control + Option + Shift + M | Toggle game mouse for first-person cameras, shift lock or dragging past the screen edge |
| Esc while captured | Release the mouse. Press Esc again to send it to the PC |
| Control + Option + Shift + S | Show frame rate, network round trip, jitter, host processing time when available and decode time |
| Control + Option + Shift + Z | Return to the manager with the connection open |
| Control + Option + Shift + Q or close either monitor | Close both monitors and stop streaming |

Z and Q are the default bindings. You can change them in Settings. macOS keeps Command-Tab and Space navigation. **Send edit keys to PC** maps Command + A/C/V/X/Y/Z to Control on Windows. **Always local** keeps Command shortcuts on the Mac.

One encrypted stream follows the focused monitor. The inactive Space retains its last frame after its first visit. Orbit pauses input during each switch and waits for a fresh decoded keyframe. Sunshine changes the output via its monitor hotkeys and provides no display identifier with each frame. Check the picture before clicking, especially if the PC’s display layout has changed.

This mode uses the Mac’s existing **Orbit GPU pairing** and two cached PC displays. A Moonlight-only pairing does not provide Orbit with the required certificate. **Open Moonlight instead** starts the standard player if these prerequisites are missing, without changing the saved preference.

### Playtesting on Wi-Fi

If the stream stutters on **Low Data**, choose **Settings → Video size & fps → 720p · 60** as well. Close both stream windows and reopen the connection. Open **Shortcuts & details** at the bottom of Orbit. The requested profile should show **1280×720, 60 fps, 4 Mbps**. Low Data at 1080p or 1440p still targets 6 Mbps and preserves the selected frame rate. A lower resolution can make small text harder to read.

Use **Control + Option + Shift + M** for game mouse input once the monitor is live. Switching monitors or returning to the desktop releases capture.

Press **Control + Option + Shift + S** while turning the camera in the same scene. Compare frame rate, round trip, jitter and decode time. A question mark means no network sample has arrived yet. These timings do not measure total input delay. If the connection is stable, compare **1080p · 60** on **Balanced** (12 Mbps) for sharper text.

**Shortcuts & details** shows which saved address answered. With Tailscale, run `tailscale ping PC_NAME` on your Mac to see whether the connection becomes direct after the first few probes. A fallback address alone does not tell you if traffic is relayed.

Saved GPU-paired PCs with cached displays show **Try video** during discovery and when Orbit control is offline. Files, Terminal and Processes still need the management service. Orbit checks for updates outside remote sessions and cancels an active update download when you connect.

## Using Moonlight from a Mac

On a paired PC with GPU streaming, Orbit opens the Desktop in Moonlight. In Orbit Settings, choose **Mac window** for a resizable window with the system title bar. Select **Always local** to keep macOS shortcuts such as Command-Tab even in full screen. This also changes how Command reaches the PC.

Orbit starts with its existing 1080p and full-screen defaults. Pick 1440p for a 2560×1440 desktop. Try the 25 Mbps Crisp target before moving to 40 Mbps. The host and network determine the available bitrate. Open **Shortcuts & details** for the requested profile. Hold Control + Option + Shift and press S in Moonlight to see actual performance.

Changes to video settings apply the next time Moonlight opens. **Open stream window** brings an existing player forward. Close the player first if you want to start a new stream.

| Hold Control + Option + Shift and press | Action |
| --- | --- |
| X or D | Toggle window mode or minimize |
| M | Toggle desktop pointing and game mouse capture |
| F1 or F2 | Switch PC displays. Add Fn for media keys. |
| Z or Q | Return to Orbit or close the stream using the default bindings |

**Monitor keys → Set up** optionally adds rules for Karabiner-Elements 15.2.3 or newer. In Complex Modifications, enable the Moonlight rules you want. Option + 1 and Option + 2 select displays. Option + W and Option + D toggle window mode and minimize. These rules are active only when Moonlight is in front.

## Install and pair Orbit

1. Download the [latest release](https://github.com/aaronbiscotti/orbit-remote/releases/latest). Install the Windows x64 setup on the PC and the Apple Silicon app on the Mac.
2. On Windows, open **This PC**. For administrator access, choose **Enable** under **Administrator service** and approve the Windows prompt. This installs the Orbit service, applies firewall rules for LAN and Tailscale, and attempts to enable Windows SSH for paired Macs.
3. On the Mac, enter the PC’s local or Tailscale address under **Add computer**. Click **Add**, then **Pair**. Enter the four-digit PIN from the Mac under **Pair device** on the PC and click **Pair**.
4. Choose **Connect** on the Mac. Orbit can now open **Terminal**, **Files** and **Processes** and send **Ctrl+Alt+Del**. Orbit uses TCP 47995 for remote management. Its local administration endpoint on 47990 stays on the PC.

### Desktop video

Install Sunshine separately on Windows. For a new setup, use base port `48989` so Sunshine’s web UI avoids Orbit’s local administration port. Keep an existing working video profile as configured.

- **Two Mac Spaces** uses Orbit’s existing Sunshine certificate, private video identity and display map. The management PIN does not provision video credentials. See the [video setup notes](native/video-bridge/README.md).
- **Single window** uses the separately installed `/Applications/Moonlight.app`. Pair Moonlight with Sunshine first. Without an Orbit video profile, **Open Moonlight** uses the saved PC address with port `48989`.
- **Windows clients** can open Moonlight separately and use Orbit for management.

### Upgrading from an older build

Update both computers. If you already enabled the administrator service, use **Settings → Administrator service → Active · Re-apply** while at the PC to refresh its separate installed copy. This restarts the Windows service. The new installer preserves its current device list on re-apply.

The new host refuses to replace an existing file during an upload. An older Windows service can still overwrite it, even with an updated Mac. Choose a unique filename when working with mixed versions. The current transfer limit is 32 MiB per file. New downloads also refuse to overwrite existing files in Downloads.

The Windows host no longer captures desktop images or handles desktop mouse and keyboard events. Without a video pairing, Orbit opens the management tools. An older client relying on the image stream will no longer receive a desktop from the updated host.

The old **Fit Window** and physical screen blanking controls are gone. Viewing or interacting with UAC prompts and the Windows lock screen depends on the streaming host. Test those screens while you still have local access if you rely on them.

## Build and test

Use Node.js 22. Run `npm ci` and `npm test` from the repository root.

On Windows, install the .NET 10 SDK and build the host before packaging the app.

```powershell
dotnet run --project tests/Orbit.Tests -c Release
./tests/Orbit.Tests/ServiceConfig.ps1
dotnet publish host/Orbit.Host -c Release -r win-x64 --self-contained true -o dist/Orbit-Host
npm run dist:win
```

On an Apple Silicon Mac, install Xcode command-line tools, CMake and Homebrew `openssl@3`. The build initializes the Moonlight C submodule and its dependencies.

```sh
npm run test:spaces:mac
npm run dist:mac
```
