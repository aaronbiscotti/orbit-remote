# macOS video modes

## Two Mac Spaces

The regular Apple Silicon build ships the C transport and the Moonlight focus helper. The two-monitor option uses the C transport directly. It launches one authenticated Sunshine session and two framed Electron windows, entering macOS full screen one window at a time. No second host session or capture of a Moonlight window is needed.

`space-session.js` coordinates focus, the per-PC monitor map, renderer epochs, input release, credits and paired window teardown. With an explicit mapping, the primary monitor comes first. Old profiles with no map use the Sunshine F1 and F2 order. Partial or duplicate mappings fail before opening a connection. `space-preload.js` exposes only video and input operations. Each renderer keeps its canvas in memory while inactive and drops its decoder. No screenshots go to disk.

The streaming profile and `video-identity.json` remain private to Orbit on the Mac. The monitor switch uses Sunshine’s Ctrl+Alt+Shift+Fn shortcut. To limit stale frames, the client coalesces focus events, drains in-flight video for 180 ms plus twice the measured RTT (up to 750 ms extra), asks for a keyframe and enables input only on presentation. This is a timing guard. Sunshine sends no explicit confirmation of which physical output is being captured.

Run `npm test` for lifecycle and routing coverage. On macOS, `npm run test:spaces:mac` opens the windows and decodes two different solid colors through the real preload and WebCodecs. It does not open a PC connection. For hardware acceptance, verify display identity, audio, dragging, quick swipes and performance on a paired PC. Try a switch to Mission Control while holding a modifier. Verify the PC does not retain the key.

## Video pairing

Two Mac Spaces uses the paired Sunshine identity in Orbit’s private `video-identity.json` and the PC’s `video` profile in `orbit-client.json`. The profile includes the pinned host certificate and app ID. Keep both files out of source control and installers. Orbit’s management PIN and a pairing in the Moonlight app each serve a different purpose. Neither creates these files for a new GPU host.

## Transport

`electron/video-session.js` verifies Sunshine’s certificate, negotiates the stream and launches the native helper. The helper uses the pinned `vendor/moonlight-common-c` submodule and statically linked OpenSSL. It sends encoded frames over standard I/O for WebCodecs to decode in the active Space.

Orbit checks the route while both hidden windows load. After verifying the route and codecs, it connects to Sunshine while macOS enters full screen one window at a time. Monitor selection waits for both transitions. Input waits for the selected monitor’s first decoded keyframe.

The transport limits outstanding video to eight frames and requests a keyframe after an encoded-frame drop. Short bursts within that budget retain their decoder references. The renderer releases decoded frames after drawing and returns credits when a Space goes inactive. Both Spaces use the selected stream size and frame rate. The host and network determine the delivered rate. Use the statistics overlay to compare frame rate, round trip, jitter and decode time.

The Apple Silicon build requires Xcode command-line tools, CMake and Homebrew OpenSSL 3. Run `npm ci`, then `npm run build:video:mac` to build only the helper and focus utility. Run `npm run dist:mac` to package the Mac app.

## Standard Moonlight modes

**Full screen** and **Mac window** open the separately installed `/Applications/Moonlight.app`. Pair it with Sunshine separately. `electron/native-video-session.js` manages one player and checks the preferred host before using a saved fallback address. If a PC has only a management pairing, **Open Moonlight** uses the saved host with the default Orbit Sunshine port (`48989`).

With cached GPU and display settings, the Mac can launch video without connecting to the management service. Terminal, Files and Processes connect on demand. Closing the manager window leaves the player running. Disconnecting or quitting Orbit stops it.
