# 04 — LAN screen streaming: Electron host → browser receiver (WebRTC + WebCodecs/WS fallback)

Checked 2026-12-26 against Electron **v45.8.2**, Chromium **156.0.8078.159**, libwebrtc **19576e37** (Chromium 156's pin), MDN BCD 8.1.14. Nothing was run on real hardware: every claim is from source/docs. **UNVERIFIED** = not confirmed from a primary source (or needs a device test).

Citation shorthands:
- `E:<path>` = https://github.com/electron/electron/blob/v45.8.2/<path>
- `C:<path>` = https://chromium.googlesource.com/chromium/src/+/refs/tags/156.0.8078.159/<path>
- `W:<path>` = https://webrtc.googlesource.com/src/+/19576e37870bfe5a0a910a32f98ff411f722f43a/<path>

---

## 1. Versions and capture APIs

Electron latest stable **45.8.2** (2026-12-18) = Chromium **156.0.8078.159**, Node 24.24.0. 46.0.0-beta.7 = Chromium 160. https://releases.electronjs.org/releases.json

| API | Specific display, no picker | Native px | 60 fps | Cursor off |
|---|---|---|---|---|
| `setDisplayMediaRequestHandler` + `getDisplayMedia` (use this) | yes (Win, mac, X11) | yes | only if requested | no |
| legacy `getUserMedia` `chromeMediaSource:'desktop'` | yes (Win, mac, X11) | yes (set min/max) | only if requested | no |
| either on Wayland/PipeWire | **no**: portal dialog, `getSources` returns one source | | | |

Docs: `E:docs/api/desktop-capturer.md`, `E:docs/api/session.md`, `E:docs/breaking-changes.md`.

```js
// main.js
const { app, session, desktopCapturer, screen, BrowserWindow, powerMonitor } = require('electron')
let wantedDisplayId            // screen.getAllDisplays()[i].id

app.whenReady().then(() => {
  session.defaultSession.setDisplayMediaRequestHandler(async (req, cb) => {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
    const src = sources.find(s => s.display_id === String(wantedDisplayId))
    if (!src) return cb(null)                       // renderer gets AbortError
    cb({ video: src, ...(req.audioRequested && { audio: 'loopback' }) })
  }, { useSystemPicker: false })                    // system picker (macOS 15+, experimental) bypasses the handler
})
const physicalSize = d => ({ w: Math.round(d.size.width * d.scaleFactor), h: Math.round(d.size.height * d.scaleFactor) })
```
```js
// renderer
const stream = await navigator.mediaDevices.getDisplayMedia({
  video: { width: { max: w }, height: { max: h }, frameRate: { ideal: 60, max: 60 } },  // no min/exact in gDM
  audio: wantAudio,
})
// legacy (id comes from desktopCapturer in main, passed via IPC)
await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: {
  chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId,
  minWidth: w, maxWidth: w, minHeight: h, maxHeight: h, minFrameRate: 60, maxFrameRate: 60 } } })
const track = stream.getVideoTracks()[0]
console.log(track.getSettings())   // assert width/height/frameRate
```

Source facts:
- **Default frame rate is 30** (max 120). `C:third_party/blink/renderer/modules/mediastream/media_stream_constraints_util_video_content.cc`
- Default max size = largest screen in physical px (`GetDisplayMediaScreenScaleFactor` on by default); policy is "any within limit", so a smaller display is not upscaled (same file).
- Electron 45: legacy `'desktop'` accepts only screen/window ids (WebContents ids fail); screen capture now arrives in `setPermissionRequestHandler` as `'display-capture'` (was `'media'`), and `Permissions-Policy: display-capture` applies to the legacy path too. `E:docs/breaking-changes.md`
- **Cursor is always composited.** macOS SCK hard-codes `showsCursor = YES` (`C:content/browser/media/capture/screen_capture_kit_device_mac.mm`); Windows/Linux set `prefer_cursor_embedded` and wrap in `DesktopAndCursorComposer` (`C:content/browser/media/capture/desktop_capture_device.cc`). Blink implements no `cursor` constraint. Cursor-off / separate cursor channel needs a native capture module.
- Capture and WebRTC input are 4:2:0 (SCK asks for `420v`; Win/Linux conversion in the capture client is UNVERIFIED).

### Per-OS behaviour
**Windows**
- WGC is used for *screen* capture only on Win11 24H2+ (build 26100); older builds use DXGI duplication with GDI fallback. `C:content/browser/media/capture/desktop_capture_device.cc`, `W:modules/desktop_capture/screen_capturer_win.cc`
- Yellow border: `WebRtcWgcRequireBorder` is off, Chromium asks `IsBorderRequired=false` (`C:media/webrtc/webrtc_features.cc`, `W:modules/desktop_capture/win/wgc_capture_session.cc`). Whether every Windows build honours it: UNVERIFIED.
- fps cap: capture period = `max(last_capture_time * 100/50, requested)`; capture slower than 8.3 ms cannot reach 60.
- DXGI `INVALID_MONITOR_ID` / unsupported session → permanent error → track ends; duplication failures are temporary (frames stall). GDI fallback may take over first: UNVERIFIED. GPU adapter change in texture path is permanent.
- Lock screen / UAC secure desktop → stall or black: UNVERIFIED.

**macOS**
- ScreenCaptureKit is default (`ScreenCaptureKitMacScreen`), NV12, sRGB, `minimumFrameInterval` from constraint, `queueDepth` not set. Display size changes are **not** tracked (only window size changes) → re-acquire on `display-metrics-changed`. `C:content/browser/media/capture/screen_capture_kit_device_mac.mm`
- Electron on 14.4+ enables `ScreenCaptureKitPickerScreen`, `ScreenCaptureKitStreamPickerSonoma`. `E:shell/browser/feature_list_mac.mm`
- Needs Screen Recording permission. Asleep/locked displays: third-party reports say SCK enumerates no displays (e.g. https://github.com/kunkundi/crossdesk/issues/402) — UNVERIFIED for Electron.
- macOS 15+ Local Network privacy also gates the host app's LAN traffic (https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy) — add `NSLocalNetworkUsageDescription`; exact effect on Electron ICE UNVERIFIED.

**Linux**: X11 enumerates XRandR monitors. Wayland = portal dialog every time.

**Virtual displays**: captured like any display *if* the OS enumerates it (SCK `SCDisplay`, DXGI output for Windows IDD, XRandR). UNVERIFIED per driver — spike this.

**All OSes**
- Static screen: capturers deliver **no frames** when nothing changed (zero-hertz). Do not treat "no frames" as failure; cache the last frame for keyframe requests in the WS path.
- Chromium holds a display-sleep wake lock while capturing (desktop_capture_device.cc; macOS SCK path UNVERIFIED). Add `powerSaveBlocker.start('prevent-display-sleep')`.
- Recovery is the app's job:
```js
track.onended = () => restartCapture()
screen.on('display-removed', restartIfMine); screen.on('display-metrics-changed', restartIfMine)
powerMonitor.on('unlock-screen', restartCapture); powerMonitor.on('resume', restartCapture)
// restartCapture = new getDisplayMedia + sender.replaceTrack(newTrack)  (no renegotiation)
```
`getDisplayMedia` normally needs a user gesture; call it from main with `win.webContents.executeJavaScript('restart()', true)`.

## 2. System audio loopback

| OS | State |
|---|---|
| Windows | works: `audio: 'loopback'` / `'loopbackWithMute'` |
| macOS ≥14.2 | works via CoreAudio Tap (default since Electron 39). **Needs `NSAudioCaptureUsageDescription`** or the track is silently `ended`; unpackaged, the terminal/IDE needs the key. `session.md` still says "Windows only" (stale vs `desktop-capturer.md`) |
| macOS ≤14.1 | ≤12.7 no audio (virtual device such as BlackHole); 13.x–14.1 UNVERIFIED (Electron 44 dropped macOS 12) |
| Linux | `PulseaudioLoopbackForScreenShare` is **disabled** by default (`C:media/base/media_switches.cc`): `--enable-features=PulseaudioLoopbackForScreenShare`; works in Electron: UNVERIFIED |

Put audio in a **different MediaStream** than video (`addTrack(audio, audioStream)`) so A/V sync cannot delay video.

## 3. Hardware encoding (WebRTC send)

```js
// main.js, before ready
app.commandLine.appendSwitch('enable-features', [
  process.platform === 'win32' && 'PlatformH264CbpEncoding',          // HW Constrained Baseline on Windows
  process.platform === 'linux' && 'AcceleratedVideoEncoder',          // VAAPI encode (off by default)
  process.platform === 'linux' && 'PulseaudioLoopbackForScreenShare',
].filter(Boolean).join(','))
```
(Call `appendSwitch('enable-features', …)` once with a comma list.) HW encode is otherwise default: `webrtc-hw-encoding`, `MediaFoundationVideoEncodeAccelerator` (`C:content/public/common/content_features.cc`, `C:media/base/media_switches.cc`). Linux may also need `--ignore-gpu-blocklist` / `VaapiIgnoreDriverChecks` / `VaapiOnNvidiaGPUs`: UNVERIFIED.

### H.264 profile matching — the main trap
Matching compares **profile + packetization-mode, not level** (`W:api/video_codecs/sdp_video_format.cc`). Hardware advertises Baseline `4200`, Main `4d00`, High `6400` with a level computed from encoder max size (`C:third_party/blink/renderer/platform/peerconnection/rtc_video_encoder_factory.cc`). Constrained Baseline `42e0` is added only with `PlatformH264CbpEncoding` (off on Windows, on Linux, never on Apple) (`…/webrtc_util.cc`). Constrained High `640c` ≠ High `6400`.

| Negotiated | Windows default | Windows + flag | macOS | Linux (flags) |
|---|---|---|---|---|
| `42e01f` (usual default) | **software OpenH264** | HW | **software** | HW |
| `64001f` | HW | HW | HW | HW |
| `4d001f` / `42001f` | HW | HW | HW | HW |

Safari's receiver offers only Constrained High + Constrained Baseline H.264 (WebKit `RTCDefaultVideoDecoderFactory.m`, https://github.com/WebKit/WebKit/tree/main/Source/ThirdParty/libwebrtc/Source/webrtc/webkit_sdk/objc/components/video_codec). So: **Windows→Safari needs the CBP flag; Mac→Safari H.264 is software → prefer H265**. Table is source-derived; confirm with getStats.

```js
function preferCodecs(transceiver) {
  const caps = RTCRtpReceiver.getCapabilities('video').codecs      // setCodecPreferences matches *receive* capabilities
  const rank = c => c.mimeType === 'video/H265' ? 0
    : c.mimeType === 'video/H264' && /packetization-mode=1/.test(c.sdpFmtpLine)
      ? (/profile-level-id=64/.test(c.sdpFmtpLine) ? 1 : /profile-level-id=(4d|4200|42e0)/.test(c.sdpFmtpLine) ? 2 : 3)
      : c.mimeType === 'video/VP8' ? 4 : c.mimeType === 'video/rtx' ? 9 : 99
  transceiver.setCodecPreferences(caps.filter(c => rank(c) < 99).sort((a, b) => rank(a) - rank(b)))
}
```
(Drops red/ulpfec; libwebrtc disables ULPFEC for H.264+NACK anyway, `W:call/rtp_video_sender.cc`.)

### Level and size
- SDP says 3.1 (`1f`) but with `level-asymmetry-allowed=1` HW encoders pick the level from the real resolution (VT uses `AutoLevel`; VAAPI defaults 4.0 and bumps; `C:media/gpu/mac/vt_video_encode_accelerator_mac.mm`, `C:media/gpu/vaapi/`). Receivers generally decode above the advertised level: UNVERIFIED per device.
- Level needed at 60 fps (H.264 Annex A): 1080p 4.2; 2560×1440/1600 5.1; 2732×2048 and 4K 5.2. Old devices may only do 1080p.
- VideoToolbox max 4096×2304 (x64 figure; ARM may be higher), 120 fps. Media Foundation max is queried from the MFT (fallback 1920×1080). HW H.264 needs **even** dimensions, else software.
- **HEVC send**: `WebRtcAllowH265Send` on; hardware only, no software fallback. Old Macs excluded from realtime HEVC.
- **AV1 send**: `WebRtcAV1HWEncode` **disabled on Windows** (enabled elsewhere); software libaom works but is CPU-heavy at >1080p60. `C:media/webrtc/webrtc_features.cc`
- HW is dropped below 360p (AV1 270p) (`ForceSoftwareForRtcLowResolutions`).

### Detect
```js
for (const r of (await pc.getStats()).values())
  if (r.type === 'outbound-rtp' && r.kind === 'video')
    console.log(r.encoderImplementation, r.powerEfficientEncoder, r.frameWidth, r.framesPerSecond,
                r.qualityLimitationReason, r.totalEncodeTime / r.framesEncoded)
```
HW ⇔ `powerEfficientEncoder === true`. Names: `OpenH264`/`libvpx`/`libaom` = software; `VideoToolbox`, `MediaFoundationVideoEncodeAccelerator`, `VaapiVideoEncodeAccelerator`, or `ExternalEncoder` = HW (exact strings UNVERIFIED; may be wrapped by SimulcastEncoderAdapter/fallback). Spec: https://w3c.github.io/webrtc-stats/#dom-rtcoutboundrtpstreamstats-powerefficientencoder

## 4. Latency and text sharpness

```js
// host
track.contentHint = 'detail'        // 'text' equivalent here; 'motion' for video/games
const tr = pc.addTransceiver(track, { direction: 'sendonly', streams: [videoStream],
  sendEncodings: [{ maxBitrate: 30e6, maxFramerate: 60, scalabilityMode: 'L1T1', priority: 'high', networkPriority: 'high' }] })
preferCodecs(tr)
async function tune(sender) {
  const p = sender.getParameters()
  p.degradationPreference = 'maintain-resolution'
  Object.assign(p.encodings[0], { maxBitrate: 30e6, maxFramerate: 60, scaleResolutionDownBy: 1 })
  await sender.setParameters(p)
}
// munge the remote ANSWER before setRemoteDescription on the sender
function boostSdp(sdp, start = 10000, max = 40000) {
  return sdp
    .replace(/(m=video[^\r\n]*\r\nc=[^\r\n]*\r\n)/g, `$1b=AS:${max}\r\n`)
    .replace(/(a=fmtp:\d+ (?![^\r\n]*apt=)[^\r\n]*(profile-level-id|profile-id|level-id)[^\r\n]*)/g,
      `$1;x-google-start-bitrate=${start};x-google-min-bitrate=2000;x-google-max-bitrate=${max}`)
}
// receiver
pc.ontrack = ({ receiver }) => {
  if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0   // Chrome 124, Firefox 115, Safari 27
  if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0       // Chrome legacy alias
}
```
(VP8 has no fmtp line; add one if you use VP8. Start/min/max bitrate values are suggestions, not measured.)

What the source says:
- **contentHint**: `detail`/`text` → `is_screencast=true` → MAINTAIN_RESOLUTION; `motion` → MAINTAIN_FRAMERATE (`W:pc/rtp_sender.cc`, `W:media/engine/webrtc_video_engine.cc`). Explicit `degradationPreference` wins. Screen tracks are already screencast.
- **Default cap is 2500 kbps** above 960×540 (screenshare floor 1200): set `maxBitrate` or text is mush. `W:video/config/encoder_stream_factory.cc`
- **Start bitrate 300 kbps**; probes at 3× and 6× then up, capped 5 Mbps if no max set → set max and `x-google-start-bitrate` for instant sharpness. `W:api/transport/bitrate_settings.h`, `W:modules/congestion_controller/goog_cc/probe_controller.cc`. `b=AS` sets the call max and overrides `x-google-max-bitrate`.
- Screencast min (padding) bitrate default 100 kbps. The 5 fps screenshare layers exist only in legacy conference mode (`x-google-flag:conference`) — never enable it.
- **Static screen (zero-hertz)**: last frame is repeated at full rate until quality converges, then 1 fps (`W:video/frame_cadence_adapter.cc`). Static QP thresholds: VP8 15, VP9 32, AV1 60, **H.264/H.265 none** (`W:video/quality_convergence_controller.cc`), so H.26x may keep repeating; measure `framesEncoded` on an idle screen.
- **scalabilityMode `L1T1`**: no temporal layers, no extra delay.
- **Loss**: keep NACK+RTX (default, 1 s history). Skip FEC on LAN. FlexFEC is receive-only unless field trial.

### Chromium's "render immediately" path
Receiver goes low-latency when playout-delay has `min == 0 && max <= 500 ms` (`W:modules/video_coding/timing/timing.cc`); with min 0 and max > 0 decode is paced at 8 ms (queue ≤ 8) (`…/frame_decode_timing.cc`). The extension `http://www.webrtc.org/experiments/rtp-hdrext/playout-delay` is offered by default, but the **sender writes it only if forced**. No JS or SDP knob sets values. Use a field trial on the Electron host:

```js
app.commandLine.appendSwitch('force-fieldtrials', 'WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/')
```
(`W:modules/rtp_rtcp/source/rtp_sender_video.cc`; switch read in `E:shell/browser/feature_list.cc`; that it reaches the renderer's webrtc is UNVERIFIED — A/B test `jitterBufferDelay/jitterBufferEmittedCount`.) Try `max_ms:0` vs `max_ms:50`. Safari/Firefox honouring the extension: UNVERIFIED. (`WebRTC-ForcePlayoutDelay` is the receive-side twin, unusable in browsers.)

## 5. Receiver codecs

| Receiver | H.264 | HEVC | VP8 | VP9 | AV1 | Pick |
|---|---|---|---|---|---|---|
| iPadOS current (Safari 27.x) | HW, CHigh/CB | HW, offered when enabled | SW | p0/p2 | HW on M3+/A17 Pro+ (UNVERIFIED), SW fallback since 27.3 | H265 (Mac host) or H264 |
| iOS 14–17 | HW | off/flagged (UNVERIFIED) | yes | partial (UNVERIFIED) | no | H264 CB |
| iOS 12.2–13 | HW (CB safest) | no | yes (UNVERIFIED) | no | no | H264 CB ≤1080p (UNVERIFIED) |
| Android Chrome | HW most devices (UNVERIFIED) | HW-dependent | yes | yes | device-dependent | H264 |
| Fire tablet (Silk) | likely HW (UNVERIFIED) | UNVERIFIED | likely | UNVERIFIED | unlikely | H264 CB / VP8 |

Sources: WebKit factory above; https://webkit.org/blog/18661/webkit-features-for-safari-27-3/ . iOS 12.0–12.1 WebRTC/unified-plan gaps: UNVERIFIED — test or use the fallback. Never hard-code: send `RTCRtpReceiver.getCapabilities('video')` (iOS 12.2+) over signalling and choose on the host.

**4:4:4**: not usable over browser WebRTC. VP9 profile 1 and H.264 `f400` are decode-only in libwebrtc ("no way of sending VP9 profile 1", `W:modules/video_coding/codecs/vp9/vp9.cc`, `…/h264/h264.cc`), no AV1 4:4:4 send path, and capture is 4:2:0 first. For crisp coloured text: native or HiDPI (2×) capture, no downscale, high bitrate. Lossless alternative: PNG dirty-rects over data channel/WS for static text (design option, unmeasured).

## 6. ICE on a LAN

- Chromium hides host IPs as `<uuid>.local` by default (`WebRtcHideLocalIpsWithMdns`, `C:third_party/blink/common/features.cc`). Obfuscation is off when the page has camera/mic permission (`C:third_party/blink/renderer/platform/p2p/filtering_network_manager.cc`). **Electron grants permission checks by default when no `setPermissionCheckHandler` is set** (`E:shell/browser/electron_permission_manager.cc`), so the Electron host likely already exposes real IPs — runtime UNVERIFIED. Force it:
```js
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns')
win.webContents.setWebRTCIPHandlingPolicy('default')          // all interfaces
win.webContents.setWebRTCUDPPortRange({ min: 50000, max: 50100 })   // {0,0} = any
```
`default_public_interface_only` / `…_and_private_interfaces` use only the default route; `disable_non_proxied_udp` kills LAN UDP. `E:docs/api/web-contents.md`
- Chrome enterprise policy `WebRtcLocalIpsAllowedUrls` exempts origins in Chrome (https://chromeenterprise.google/policies/#WebRtcLocalIpsAllowedUrls); no Electron equivalent needed.
- **One real side is enough**: the receiver may offer only `.local` names (resolution needs mDNS/UDP 5353 and can fail across VLANs/guest Wi-Fi). If the receiver reaches the host's real candidate, the host learns it as **peer-reflexive** (RFC 8445 §7.3.1.3, https://www.rfc-editor.org/rfc/rfc8445#section-7.3.1.3). Signal the host's candidates to the receiver promptly.
- **No internet**: `new RTCPeerConnection({ iceServers: [] })` — host candidates only. Signalling must also be local. Host machine must have a non-loopback interface up.
- **ICE-TCP**: Chromium never listens (`set_allow_tcp_listen(false)`, `C:third_party/blink/renderer/platform/p2p/port_allocator.cc`), so browser↔Electron cannot connect over direct TCP. UDP blocked → TURN-TCP you run yourself, or the WebSocket path.
- `iceTransportPolicy`: keep `'all'` (`'relay'` needs TURN).
- Multi-NIC/VPN: all interfaces are offered; full-tunnel VPN or client isolation can break both mDNS and routes. Show the selected pair (`transport.selectedCandidatePairId`), offer an interface picker for the signalling URL, filter candidates by subnet if needed.
- Windows Firewall must allow the Electron binary inbound UDP (prompts on first listen).

## 7. Local Network Access (LNA)

Rule: a permission is checked only when a request goes to a **more private** space (public→local/loopback, local→loopback), and only a **secure context** may ask; insecure contexts are refused. https://developer.chrome.com/blog/local-network-access , https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Local_network_access

| Scenario | Chrome 156 | Firefox | Safari |
|---|---|---|---|
| (a) page `http://192.168.x.x` → ws/WebRTC to same LAN | no check (local→local) | no check | no LNA |
| (b) `https://public` → `http(s)`/fetch LAN | prompt `local-network` (142+, split 145+) | prompt (~153+, UNVERIFIED) | no LNA |
| (b) `https://public` → `ws://LAN` | WebSocket checks enabled in source; whether the grant also lifts mixed-content for `ws://`: **UNVERIFIED** | WebSockets gated since 154 (https://www.firefox.com/en-US/firefox/154.0/releasenotes/) | mixed content blocks `ws://` |
| (c) WebRTC `https://public` → LAN peer | **not enforced**: `LocalNetworkAccessChecksWebRTC` disabled (`C:services/network/public/cpp/features.cc`); planned (https://chromestatus.com/feature/5065884686876672) | UNVERIFIED (likely not) | no LNA |

- Electron itself disables `LocalNetworkAccessChecks` (`E:shell/browser/feature_list.cc`).
- `fetch(url, { targetAddressSpace: 'local' })` or a private-IP literal gets the mixed-content exemption once granted. Old PNA preflight headers are not needed.
- Field (Finch) config can differ from source defaults: UNVERIFIED.
- Safari: no LNA yet (WebKit PR https://github.com/WebKit/WebKit/pull/72725, state as of Sept 2026, UNVERIFIED since). iOS app-level Local Network prompt for Safari itself: UNVERIFIED.
- **Design consequence**: serve the viewer **from the host on the LAN** (top-level navigation); avoid public-HTTPS→LAN.

## 8. WebCodecs + WebSocket fallback

Support: `VideoEncoder`/`Decoder`/`VideoFrame` Chrome 94, Safari/iOS 16.4, Firefox 130; **secure context only** (IDL `SecureContext`). `MediaStreamTrackProcessor`: Chrome 94 (non-standard, main thread — fine in Electron), Safari 18 (standard, worker), Firefox none. `WebSocketStream` Chrome only. `WebTransport` Safari 26.4. (MDN BCD)

So `http://192.168.x.x` receivers get **no WebCodecs** (WebRTC still works there). Options: https with a locally trusted/self-signed cert (user friction), or JPEG.

```js
// host (Electron renderer, secure)
const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader()
let seq = 0, acked = 0, wantKey = true, last = null
const enc = new VideoEncoder({ error: restart, output: chunk => {
  const h = new DataView(new ArrayBuffer(13))
  h.setUint8(0, chunk.type === 'key' ? 1 : 0); h.setUint32(1, ++seq); h.setFloat64(5, chunk.timestamp)
  const body = new Uint8Array(chunk.byteLength); chunk.copyTo(body)
  ws.send(new Blob([h.buffer, body]))
}})
const cfg = { codec: 'avc1.640034' /* High 5.2; baseline: avc1.42e034 */, width: w, height: h, framerate: 60,
  bitrate: 20e6, bitrateMode: 'variable', latencyMode: 'realtime', hardwareAcceleration: 'prefer-hardware',
  avc: { format: 'annexb' } }        // SPS/PPS in-band, decoder needs no description
if (!(await VideoEncoder.isConfigSupported(cfg)).supported) cfg.hardwareAcceleration = 'no-preference'
enc.configure(cfg)
function push(frame) {
  // drop BEFORE encoding: dropping an encoded delta breaks the chain
  if (enc.encodeQueueSize > 1 || ws.bufferedAmount > 256 * 1024 || seq - acked > 3) return
  enc.encode(frame, { keyFrame: wantKey }); wantKey = false
}
ws.onmessage = e => { const m = JSON.parse(e.data)
  if (m.ack) acked = m.ack
  if (m.key) { wantKey = true; if (last) push(last) } }          // static screen emits no frames
for (;;) { const { value: f, done } = await reader.read(); if (done) break
  last?.close(); last = f; push(f) }
```
```js
// viewer
ws.binaryType = 'arraybuffer'
let needKey = true
const dec = new VideoDecoder({ output: f => { ctx.drawImage(f, 0, 0); f.close() }, error: () => resetAndAskKey() })
dec.configure({ codec: 'avc1.640034', optimizeForLatency: true })   // no description => Annex B
ws.onmessage = ({ data }) => {
  const h = new DataView(data), key = h.getUint8(0) === 1, seq = h.getUint32(1)
  ws.send(JSON.stringify({ ack: seq }))
  if (dec.decodeQueueSize > 3) needKey = true
  if (needKey && !key) return ws.send('{"key":1}')                  // throttle this
  needKey = false
  dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: h.getFloat64(5), data: new Uint8Array(data, 13) }))
}
```
`annexb` vs `avcc`: `avcc` puts SPS/PPS in `metadata.decoderConfig.description` and length-prefixes NALs. https://w3c.github.io/webcodecs/avc_codec_registration.html . Safari Annex B decode: test on device (UNVERIFIED).

**JPEG tier** (insecure context / old browsers): host `OffscreenCanvas.convertToBlob({type:'image/jpeg', quality:0.8})`; one frame in flight (send next on ack); only send when a new frame arrives.
```js
ws.binaryType = 'blob'
ws.onmessage = async ({ data }) => {
  if (self.createImageBitmap) { const b = await createImageBitmap(data); ctx.drawImage(b, 0, 0); b.close() }   // Safari 15+
  else await new Promise(r => { const u = URL.createObjectURL(data), i = new Image()
    i.onload = () => { ctx.drawImage(i, 0, 0); URL.revokeObjectURL(u); r() }; i.src = u })
  ws.send('ack')
}
```
Realistic 1080p (estimates, **UNVERIFIED**, benchmark): JPEG 20–30 fps at ~30–90 Mbit/s; WebP much slower to encode; H.264 WebCodecs 60 fps with HW, 50–150 ms glass-to-glass on good Wi-Fi vs ~30–80 ms for tuned WebRTC. TCP stalls on Wi-Fi loss, so keep ≤3 frames in flight.

## 9. Measuring latency

`requestVideoFrameCallback` (Chrome 83, Safari 15.4, Firefox 132) metadata: `presentationTime`, `expectedDisplayTime`, `captureTime`, `receiveTime`, `rtpTimestamp`. For WebRTC, `captureTime` is estimated in the receiver's clock from RTCP SR (or abs-capture-time) and may be absent for the first seconds. https://wicg.github.io/video-rvfc/

```js
function onFrame(now, m) {
  if (m.captureTime !== undefined) hud.glassMs = m.expectedDisplayTime - m.captureTime   // excludes compositor→capture and panel
  if (m.receiveTime !== undefined) hud.recvToShowMs = m.expectedDisplayTime - m.receiveTime
  video.requestVideoFrameCallback(onFrame)
}
video.requestVideoFrameCallback(onFrame)

// abs-capture-time is offered "stopped": enable on Chromium peers before createOffer (API Chrome 117+, not Safari/Firefox)
const ext = tr.getHeaderExtensionsToNegotiate()
for (const e of ext) if (e.uri.endsWith('/abs-capture-time')) e.direction = 'sendrecv'
tr.setHeaderExtensionsToNegotiate(ext)

// data-channel clock sync (NTP style); keep the sample with smallest rtt
const t = () => performance.timeOrigin + performance.now()
// A: send {t0:t()}   B: reply {t0, t1, t2}   A: at t3
const rtt = (t3 - t0) - (t2 - t1), offset = ((t1 - t0) + (t2 - t3)) / 2      // B = A + offset
```
getStats (difference between two samples):
- send: `totalEncodeTime/framesEncoded`, `totalPacketSendDelay/packetsSent`
- recv: `jitterBufferDelay/jitterBufferEmittedCount`, `totalDecodeTime/framesDecoded`, `totalProcessingDelay/framesDecoded`, `framesDropped`, `freezeCount`
- pair: `currentRoundTripTime`

**Automated test**: the captured test window draws `Date.now()` (or a frame counter) as 40 black/white 16 px blocks each rAF; the viewer (same machine, same clock) reads them in rVFC:
```js
ctx.drawImage(video, 0, 0, 640, 16, 0, 0, 640, 16)
const px = ctx.getImageData(0, 0, 640, 16).data
let v = 0; for (let i = 0; i < 40; i++) v = v * 2 + (px[(8 * 640 + i * 16 + 8) * 4] > 127)
samples.push(Date.now() % 2 ** 40 - v)          // report p50/p95
```
CI without a real screen: feed `canvas.captureStream(60)` instead of desktop capture (tests encode→render), plus one Xvfb/Xorg-dummy run for real capture. Two-machine or true glass-to-glass: film both screens with a high-speed camera. Sharpness: render known small coloured text, compare crop PSNR/SSIM after 1 s idle.

---

## Recommended settings

```
Electron          45.8.2 (Chromium 156)
Capture           setDisplayMediaRequestHandler (match display_id) + getDisplayMedia
                  {width:{max:physW}, height:{max:physH}, frameRate:{ideal:60,max:60}}; even dimensions
                  permission 'display-capture'; restart on track end / display change / unlock / resume
Audio             audio:'loopback' in a separate MediaStream; macOS NSAudioCaptureUsageDescription
Switches          enable-features:  win PlatformH264CbpEncoding
                                    linux AcceleratedVideoEncoder,PulseaudioLoopbackForScreenShare
                  disable-features: WebRtcHideLocalIpsWithMdns
                  force-fieldtrials: WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/      (verify effect)
Codec             H265 if receiver + HW encoder support it (esp. Mac→Safari), else H264 High 64001f,
                  then 4d001f / 42001f / 42e01f, packetization-mode=1; VP8 last. No AV1 by default, no 4:4:4
Sender            contentHint 'detail' ('motion' for video mode); degradationPreference 'maintain-resolution'
                  maxBitrate 30 Mbps (1080p60: 15–20; 4K: 50); maxFramerate 60; L1T1; scaleResolutionDownBy 1
SDP (on answer)   x-google-start-bitrate=10000; min 2000; max 40000; b=AS:40000
Loss              NACK + RTX on; drop red/ulpfec
Receiver          jitterBufferTarget=0; playoutDelayHint=0; <video autoplay muted playsinline>
ICE               iceServers:[]; iceTransportPolicy 'all'; IP policy 'default'; UDP 50000–50100
Serving           viewer served by the host over http://LAN-IP (WebRTC works; no LNA)
Fallback          UDP fails → https page: WebCodecs H264 annexb, latencyMode 'realtime', ≤3 frames in flight
                  http page or old browser: JPEG q0.8 over WS, 1 in flight
Verify at runtime powerEfficientEncoder===true, frame size = native, fps≈60, qualityLimitationReason 'none'
```
Bitrates are starting points, not measurements.

**Spike first (highest risk)**: (1) HW encoder actually used per OS/receiver pair; (2) playout-delay field trial takes effect; (3) capture of the virtual display at 60 fps; (4) real host IPs in Electron candidates; (5) iOS 12 device behaviour.
