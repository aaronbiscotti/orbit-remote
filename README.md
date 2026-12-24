# Orbit

## Two monitors on a Mac

Choose **Settings → Open stream in → Two Mac Spaces** in Orbit on your Mac. The choice applies on the next stream. It leaves an existing Moonlight session alone. Keep the current setting if you want a single Moonlight window.

Orbit opens two native full-screen windows. Your usual Mac desktop stays available. Use a horizontal trackpad swipe or **Control + ← / →** to change Spaces. macOS controls the order of Spaces. Use Mission Control to rearrange them if necessary.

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

Start with **Balanced** (12 Mbps) and **1080p · 60**. Reopen the stream after changing its settings. In a live Space, press **Control + Option + Shift + M** to send relative mouse movement. Returning to the desktop or switching monitors releases capture. Enable it again when the monitor is live.

Use **Control + Option + Shift + S** while turning the camera in the same scene. If network round trip or jitter spikes, try **Low Data** (6 Mbps) at the same resolution first. If the connection is stable and the Mac display and game support it, compare **1080p · 120**. The overlay shows individual timings. Total input delay also depends on the game, input devices and display.

The stream panel shows which saved address answered. If using Tailscale, run `tailscale ping PC_NAME` with the PC’s Tailscale name to check whether it reaches a direct connection after the first few probes. If Orbit control is offline but the Mac has a paired GPU host and cached displays, **Try video** can still reach Sunshine. Files and Terminal require the control service.

## Using Moonlight from a Mac

On a paired PC with GPU streaming, Orbit opens the Desktop in Moonlight. In Orbit Settings, choose **Mac window** for a resizable window with the system title bar. Select **Always local** to keep macOS shortcuts such as Command-Tab even in full screen. This also changes how Command reaches the PC.

Orbit starts with its existing 1080p and full-screen defaults. Pick 1440p for a 2560×1440 desktop. Try the 25 Mbps Crisp target before moving to 40 Mbps. The host and network determine the available bitrate. The stream panel shows the requested profile. Hold Control + Option + Shift and press S in Moonlight to see actual performance.

Changes to video settings apply the next time Moonlight opens. **Open stream window** brings an existing player forward. Close the player first if you want to start a new stream.

| Hold Control + Option + Shift and press | Action |
| --- | --- |
| X or D | Toggle window mode or minimize |
| M | Toggle desktop pointing and game mouse capture |
| F1 or F2 | Switch PC displays. Add Fn for media keys. |
| Z or Q | Return to Orbit or close the stream using the default bindings |

**Monitor keys → Set up** optionally adds rules for Karabiner-Elements 15.2.3 or newer. In Complex Modifications, enable the Moonlight rules you want. Option + 1 and Option + 2 select displays. Option + W and Option + D toggle window mode and minimize. These rules are active only when Moonlight is in front.

## Orbit host and legacy desktop mode

A high-performance, installable **Electron + Native SIMD/SYSTEM Remote OS Takeover** application for Windows (Host + Client) and macOS (Client). Instead of continuous high-bitrate video streaming that freezes or blurs on fluctuating networks, Orbit pairs a GPU-accelerated Electron interface with a native C# / Win32 / AVX2 SIMD **`LocalSystem` (`NT AUTHORITY\SYSTEM`) session takeover engine** over pinned TLS (`0 KB/s` when static).

## Why Orbit Remote OS Takeover Instead of Video Streaming?

1. **Zero Idle Bitrate & Sub-Millisecond Hardware AVX2 SIMD Dirty Tiles**:
   - Captures the desktop directly into a persistent Win32 `CreateDIBSection` (`SRCCOPY | CAPTUREBLT`) with zero per-frame allocations.
   - Diffs `1920×1080` frames in **`0.84 ms` (`1,191 fps` capacity)** using hardware AVX2 `Vector256<byte>` SIMD intrinsics, crops tight dirty sub-rectangles, and encodes only the changed pixels (`PNG` for lossless text or adaptive `JPEG`).
   - Renders dirty sub-tiles directly onto a GPU-accelerated `<canvas desynchronized="true">` in Electron using asynchronous off-thread `createImageBitmap()` decoding and `ArrayBuffer` zero-copy IPC.
   - Waits for a lightweight `frame_ack` after every delta so frames never queue up or corrupt over weak Wi-Fi or Tailscale. When your desktop is static, Orbit sends **`0 KB/s`**.
2. **Full `SYSTEM` & UAC Administrator Prompt (`WinSta0\Winlogon`) Control**:
   - Standard user or even elevated user-desktop streaming processes go blind when Windows switches to the **`WinSta0\Winlogon` Secure Desktop** for **UAC Administrator prompts** or the **Windows Lock / Login Screen**.
   - Orbit's bundled Windows engine includes a native `LocalSystem` service (`OrbitHostService`) that spawns the takeover agent inside the active console session (`WTSGetActiveConsoleSessionId()`) as `NT AUTHORITY\SYSTEM`, dynamically attaching its capture and input threads via `OpenInputDesktop` / `SetThreadDesktop` to both `WinSta0\Default` and `WinSta0\Winlogon`.
   - You can see and click **"Yes" on UAC Administrator prompts**, interact with elevated Task Manager/apps, send `Ctrl+Alt+Delete` (`SendSAS`), and unlock the Windows Lock Screen remotely from your Mac.
3. **Native OS Control Panels (Zero Video Bandwidth)**:
   - **Desktop Takeover**: Interactive dirty-tile desktop with Mac `⌘ Command ⇄ Ctrl` shortcut translation, dynamic resolution matching (`Fit Window`), and a **Physical PC Privacy Curtain** (`WDA_EXCLUDEFROMCAPTURE`) that blanks your physical PC monitor while you work from your Mac.
   - **Remote Terminal**: Execute PowerShell or CMD commands directly on your PC as Administrator/`SYSTEM` and read output as pure text.
   - **Remote Files**: Browse Windows drives and folders, download files to your Mac (`~/Downloads`), and upload files from your Mac to your PC.
   - **Remote Processes**: Inspect running Windows processes (with PID, RAM usage, and `Elevated` status), end stuck tasks, or lock/restart the PC.

## Install & Quick Start

### 1. Install Orbit
- **Windows PC**: Run **`Orbit Setup 1.0.0.exe`** (in `dist/electron/` or from GitHub Actions `Orbit-Windows-Installer`) to install the unified Orbit Electron app with the bundled native `Orbit.Host` engine.
- **Mac**: Open **`Orbit-mac-arm64.dmg`** (from GitHub Releases, for Apple Silicon) and drag `Orbit.app` to `Applications`.

### 2. Set Up Your Windows PC (**Host This PC** tab)
1. Open **Orbit** on your Windows PC. The bundled native takeover engine (`127.0.0.1:47990` / TLS `47995`) starts automatically.
2. Under **Step 1 · Protect This PC**, set an Orbit Host password (at least 12 characters) and click **Save Password**.
3. Under **Step 2 · Windows Firewall & UAC Service**, click:
   - **Allow Firewall (`47995`)** to allow LAN and Tailscale (`100.64.0.0/10`) connections.
   - **Enable SYSTEM & UAC Takeover** once while at the PC and approve the UAC prompt. This registers `OrbitHostService` (`LocalSystem`) so UAC prompts and the lock screen remain visible and clickable when you are away.

### 3. Connect & Take Over from Your Mac (**Remote Takeover** tab)
1. Open **Orbit** on your Mac and enter your PC's LAN IP or Tailscale (`100.x.x.x`) IP.
2. Click **Pair This Device →**. A 4-digit pairing PIN appears on your Mac.
3. Enter that 4-digit PIN in **Step 3 · Pair a Remote Mac or PC** on your Windows PC and click **Pair Device →**.
4. Click **Take Over PC →** on your Mac to take control of your Windows PC.

## Build & Verify from Source

```powershell
# 1. Run native SIMD + protocol + SYSTEM architecture unit tests (47 assertions)
dotnet run --project tests/Orbit.Tests -c Release

# 2. Publish native Windows takeover engine (bundled into Electron extraResources)
dotnet publish host/Orbit.Host -c Release -r win-x64 --self-contained true -o dist/Orbit-Host

# 3. Install Electron dependencies & run smoke test
npm install
npm run smoke

# 4. Build installable packages
npm run dist:win   # Produces dist/electron/Orbit Setup 1.0.0.exe
npm run dist:mac   # Apple Silicon, requires CMake, Xcode command-line tools and Homebrew openssl@3
```

GPL-3.0; see [NOTICE](NOTICE) and [LICENSE](LICENSE).
