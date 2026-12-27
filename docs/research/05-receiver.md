# 05 — Browser receiver: platform facts (checked 2026-12-26)

Page modes: **A** = `http://<LAN-IP>:port` served by the desktop app (insecure context). **B** = public `https://` deployment (secure).
Current versions: iOS/iPadOS Safari 27.3 (2026-12-14), Chrome ~159.

**Evidence tags:** `[BCD]` = @mdn/browser-compat-data 8.1.14 (2026-12-17). `[SRC]` = WebKit/Chromium `main` source read 2026-12-26 (shipping builds may differ). `[DOC]` = vendor doc/release note. `UNVERIFIED` = not confirmed by a primary source or not device-tested. **Nothing here was tested on a device.**

## 0. Design-shaping facts

1. **iPad element fullscreen is unfit for a remote desktop** (§2.1): swipe-down exits, un-removable X, a "typing in full screen" alert triggered by ordinary *touch taps*, letters/digits from hardware keyboards are withheld in current source. Use a **Home Screen web app** for fullscreen on iPad.
2. **iPhone has no element fullscreen** `[BCD]`. Home Screen web app only.
3. **https page → `ws://LAN-IP`** is mixed content. Chrome 147+ allows it after a Local Network Access (LNA) prompt; assume Safari does not. Mode B needs a public `wss://` signaling path; media then goes P2P over the LAN by WebRTC.
4. **Mode A loses** Wake Lock, WebCodecs, coalesced pointer events, Service Worker, async clipboard, crypto.subtle, Keyboard Lock. It keeps the core: WebRTC, DataChannel, WebSocket, Pointer Events, Fullscreen.

## 1. Insecure-context (mode A) API matrix

| API | http://LAN-IP | Notes |
|---|---|---|
| RTCPeerConnection (recvonly), RTCDataChannel, getStats | yes | Not `[SecureContext]`. Only `getUserMedia` is. iOS 11+ `[BCD]` |
| WebSocket `ws://` | yes | Same-origin to the desktop app |
| Pointer Events | yes | iOS **13+** (12 = Touch Events only) `[BCD]` |
| `getCoalescedEvents()` | **no** | `[SecureContext]` in WebKit, Chromium, Firefox IDL `[SRC]` |
| `getPredictedEvents()` | yes | Not restricted in WebKit/Chromium IDL `[SRC]`; iOS 18.2+ |
| `pointerrawupdate` | **no** | Chromium `[SecureContext]` `[SRC]`; Safari none at all `[BCD]` |
| Fullscreen API | yes | See §2 |
| `crypto.getRandomValues` | yes | iOS 5+ |
| `crypto.subtle`, `crypto.randomUUID` | **no** | randomUUID also needs iOS 15.4 |
| WebCodecs `VideoDecoder` | **no** | Spec + Chromium `[SecureContext]`; WebKit IDL lacks it `[SRC]` but do not rely on that |
| Screen Wake Lock | **no** | `navigator.wakeLock` undefined |
| Service Worker / offline | **no** | |
| Manifest install (Chrome "Install app") | **no** | Android gives a plain shortcut that opens in a tab. UNVERIFIED on device |
| iOS Add to Home Screen standalone | likely yes | Not an installability-gated feature. UNVERIFIED over http (§2.3) |
| Gamepad | probably | Spec says secure-only; WebKit/Chromium IDL do not enforce `[SRC]`. UNVERIFIED |
| Keyboard Lock | **no** | |
| `navigator.clipboard` | **no** | Use `paste` event `clipboardData` and `execCommand('copy')` in a gesture |
| WebTransport | **no** | Secure-only |

Sources: <https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts/features_restricted_to_secure_contexts>, <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/dom/PointerEvent.idl>, <https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/events/pointer_event.idl>

```js
const caps = {
  secure: window.isSecureContext,
  pointer: !!window.PointerEvent,
  wakeLock: 'wakeLock' in navigator,
  elementFS: !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen),
  iOS: /iP(ad|hone|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1),
  standalone: navigator.standalone === true || matchMedia('(display-mode: standalone),(display-mode: fullscreen)').matches,
};
```

### 1.1 Reaching the LAN from mode B (and ICE)
- Chrome: permission prompt for public → local requests; WebSocket/WebTransport gated since 147. Mixed content is relaxed for private-IP literals and `.local` once granted; a public DNS name resolving to a private IP is not exempt. Permission can only be requested from a secure page. A local http page → local is not gated. <https://developer.chrome.com/blog/local-network-access> (the blog's "WebSockets not gated yet" note is outdated; `[BCD]` `api.WebSocket.local_network_access` = 147).
- WebRTC LNA gating exists but is **disabled by default** in Chromium (`kLocalNetworkAccessChecksWebRTC`) `[SRC]`; it may ship later: <https://chromestatus.com/feature/5065884686876672>. Build UI for a denied/required permission.
- Firefox 153+ also has `local-network` permission `[BCD]`.
- Safari https → `ws://` LAN: assume blocked. UNVERIFIED.
- Browsers hide receiver host candidates behind random `*.local` mDNS names. Put the desktop's **real IP host candidates** in its SDP/trickle so the receiver initiates checks (desktop learns peer-reflexive address); also resolve mDNS on the desktop. Test iOS with `iceServers: []` and no getUserMedia: UNVERIFIED.
- iOS non-Safari browsers (Chrome/Firefox iOS) need the OS **Local Network** permission; Safari is reported exempt. <https://issues.webrtc.org/issues/42221977> UNVERIFIED for iOS 27.

## 2. Fullscreen

### 2.1 iPadOS element fullscreen (Safari tab)
`[BCD]` iPad only (16.4+ unprefixed, 12+ `webkit` prefix); "Shows an overlay button which can not be disabled. Swiping down exits." <https://caniuse.com/mdn-api_element_requestfullscreen>

`[SRC]` further hazards:
- **Phishing heuristic.** Each touch lift is scored by *vertical* distance ÷ time since the previous one (`yWeight 1, xWeight 0, requiredScore 0.1, rampUp 0.25 s`). By my arithmetic ~5 quick taps at widely different heights trip the modal *"It looks like you are typing while in full screen"*, which suspends media and page scripts until answered. A page cannot disable it. (Effect of Pencil/trackpad clicks: UNVERIFIED.)
  <https://github.com/WebKit/WebKit/blob/main/Source/WebKit/UIProcess/ios/fullscreen/WKFullScreenViewController.mm>, `.../FullscreenTouchSecheuristicParameters.cpp`
- **Keyboard filtering.** On iPad, fullscreen is granted *without* keyboard access: only control keys (Backspace…CapsLock), Space…Delete/arrows, numpad/F-keys and OEM punctuation are dispatched; **A–Z and 0–9 are not**; Esc exits. <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/page/EventHandler.cpp> (`isKeyEventAllowedInFullScreen`), `.../WebProcess/FullScreen/WebFullScreenManager.cpp`. Safari 26.4 notes mention fullscreen reflecting hardware-keyboard attachment, so behaviour may be better on-device: **UNVERIFIED, test first**. <https://developer.apple.com/documentation/safari-release-notes/safari-26_4-release-notes>
- Focusing a text input exits fullscreen (26.0 narrowed this to text-entry elements only) `[DOC]` <https://developer.apple.com/documentation/safari-release-notes/safari-26-release-notes>
- `keyboardLock:'browser'` (Safari 26.4) is https-only `[DOC]` and in current source is enabled only for the desktop idiom, not iPad `[SRC]`. <https://webkit.org/blog/17862/webkit-features-for-safari-26-4/>
- 27.3: `requestFullscreen()` now consumes user activation `[DOC]` <https://webkit.org/blog/18661/webkit-features-for-safari-27-3/>

**Living with it:** on iPad, offer Home Screen install as the primary "fullscreen". Treat element fullscreen as an optional view-mostly mode; never put drag-down gestures near it; on `fullscreenchange` show a one-tap "Resume fullscreen" chip (re-entry needs a gesture).

```js
const el = document.documentElement;
function goFullscreen() {            // call synchronously from a click/pointerup
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (!req) return showInstallHint(); // iPhone
  const p = req.call(el, { navigationUI: 'hide' });
  if (p) p.catch(showInstallHint);
}
['fullscreenchange','webkitfullscreenchange'].forEach(t => document.addEventListener(t, onFsChange));
```

### 2.2 Android / desktop
- Chrome Android / Samsung Internet / Firefox: element fullscreen works (works over http). Pass `{navigationUI:'hide'}`. System swipes reveal bars; **Back exits fullscreen** and cannot be blocked. Silk is Chromium-based: UNVERIFIED behaviour.
- Fire `requestFullscreen` on the **root element**, not the `<video>` (avoids native video UI).
- Lock orientation after entering: `screen.orientation.lock('landscape').catch(()=>{})` (not Safari) `[BCD]`.

### 2.3 Home Screen / standalone
- iOS/iPadOS 26+: sites added to Home Screen open as web apps by default ("Open as Web App" toggle). <https://webkit.org/blog/17333/webkit-features-in-safari-26-0/> Older iOS needs the meta tag. Over http: expected to work, **UNVERIFIED**.
- Standalone has separate storage from Safari (pairing again). Without a manifest the current URL is saved; with one, `start_url` wins — do not let it drop the pairing token. Whether the `#fragment` survives: UNVERIFIED.
- Android: `display: fullscreen` (with `standalone` fallback) applies only to installable (https) apps; so mode B only.
```html
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover,interactive-widget=overlays-content">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/app.webmanifest"> <!-- {"display":"fullscreen","display_override":["fullscreen","standalone"]} -->
```

### 2.4 Layout, insets, gestures
```css
html,body{margin:0;width:100%;height:100%;overflow:hidden;overscroll-behavior:none;background:#000}
#stage{position:fixed;inset:0;height:100vh;height:100dvh; /* dvh: iOS 15.4, Chrome 108 */
  touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}
.toolbar{padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
```
```js
const stage = document.getElementById('stage');
['touchstart','touchmove','touchend'].forEach(t =>
  stage.addEventListener(t, e => e.preventDefault(), {passive:false}));   // scroll, zoom, loupe, Scribble, double-tap
['gesturestart','gesturechange','contextmenu','selectstart','dblclick','dragstart']
  .forEach(t => document.addEventListener(t, e => e.preventDefault(), {passive:false}));
stage.addEventListener('wheel', onWheel, {passive:false});                // preventDefault inside (also stops ctrl+wheel zoom)
```
- `preventDefault` on touchstart suppresses synthetic `click`: keep toolbar buttons outside `#stage` or use `pointerup`.
- iOS ignores `user-scalable=no` for pinch in Safari tabs; the handlers above are what block it. `touch-action:none` iOS 13+ `[BCD]`; iPadOS has ignored it on SVG (reported), so put it on an HTML wrapper.
- `overscroll-behavior` iOS 16+ `[BCD]`; fixed, non-scrollable root covers older.
- **System edge gestures (Home, app switcher, Notification/Control Center, Slide Over, Android back/home) cannot be prevented by a page.** Keep hit targets ≥ ~20 px from edges; suggest iPad **Guided Access** / Android **screen pinning** in help. Android Back: push a history entry and handle `popstate` (not for gesture exit from fullscreen).
- Stage Manager / iPadOS 26 windows / Split View: any size and aspect, window controls top-left. Always drive layout from `resize`/`visualViewport`, debounce ~250 ms before asking the host for a new mode; offer letterbox. Overlap of window controls with web app content: UNVERIFIED.

## 3. Keep awake
- Wake Lock: Chrome 84, Samsung 14, Firefox 126, iOS 16.4 (Home Screen apps only from **18.4**), **https only**. <https://caniuse.com/wake-lock>, <https://bugs.webkit.org/show_bug.cgi?id=254545>
```js
let lock;
async function keepAwake(){ try{ lock = await navigator.wakeLock.request('screen'); }catch(e){} }
document.addEventListener('visibilitychange', ()=>{ if(!document.hidden) keepAwake(); }); // auto-released when hidden
```
- **The stream itself keeps the screen on (good news for mode A):**
  - WebKit `shouldDisableSleep()`: a playing element whose `MediaStream` has a *remote video track* blocks display sleep, muted or not (not if `loop`). `[SRC]` <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/html/HTMLMediaElement.cpp>. Which iOS version introduced it: UNVERIFIED.
  - Chromium `VideoWakeLock`: active for a playing MediaStream video on a visible page. `[SRC]` <https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/html/media/video_wake_lock.cc>
- NoSleep.js trick (<https://github.com/richtr/NoSleep.js>): only needed pre-connection / on old devices; needs a gesture; per the WebKit code the clip needs an audio track, not muted, no `loop` (seek instead). Unreliable reports on current iOS: UNVERIFIED. Don't ship it unless device tests show a need.

## 4. Autoplay, audio, lifecycle

```html
<video id="v" autoplay muted playsinline webkit-playsinline disablepictureinpicture disableremoteplayback></video>
```
```js
v.muted = true; v.srcObject = stream;
v.play().catch(() => showTapToStart());          // NotAllowedError: Low Power Mode, policy
unmuteBtn.onclick = () => { v.muted = false; v.play().catch(()=>{ v.muted = true; v.play(); }); };
```
- Muted inline autoplay: iOS 10+ <https://webkit.org/blog/6784/new-video-policies-for-ios/>. Low Power Mode can still block: keep a tap-to-start (<https://developer.apple.com/forums/thread/709821>, anecdotal). Unmuting needs a gesture. Consider a separate `<audio>` for sound so video never depends on unmute.
- On app switch/lock: iOS suspends the page; expect timers stopped, video frozen/black on return, WebSocket/ICE possibly dead **without events having fired yet**. <https://bugs.webkit.org/show_bug.cgi?id=175472> (old, still the pattern). Exact survival time: UNVERIFIED.
- Events: `visibilitychange`, `pagehide`/`pageshow` (iOS lacks `freeze`/`resume`; Chromium has them), `online`/`offline`, `pc.onconnectionstatechange`, `ws.onclose`, `track.onmute/onunmute/onended`, video `pause`.
```js
async function resume(){
  if (document.hidden) return;
  v.play().catch(showTapToStart); keepAwake();
  const alive = await ping(ctl, 700);                 // app-level ping on DataChannel/WS; never trust readyState
  if (!alive || !['connected'].includes(pc.connectionState)) return rebuild(); // new WS + new PC
  const n = await framesDecoded(pc); await sleep(700);
  if (await framesDecoded(pc) === n) { v.srcObject = null; v.srcObject = stream; v.play();
    ctl.send('{"t":"keyframe"}'); setTimeout(verifyOrRebuild, 1000); }
}
['visibilitychange','pageshow','online','focus'].forEach(t => addEventListener(t, resume, true));
document.addEventListener('visibilitychange', () => document.hidden && releaseAllKeysAndPointers());
addEventListener('blur', releaseAllKeysAndPointers);
```
Host side must also release stuck keys/buttons on heartbeat loss. Note static desktop content may produce no new frames — make the host send periodic frames or compare `bytesReceived` too.

## 5. Input

### 5.1 Pointer Events (iOS 13+, Chrome 55, Samsung 6, Firefox 59)
- `pointerType` touch/pen/mouse; `pressure`, `tiltX/Y` (iOS 13+), `altitudeAngle/azimuthAngle` (iOS **18.2+**, Chrome 86); older iOS: `TouchEvent` `force`, `altitudeAngle`, `azimuthAngle`, `touchType==='stylus'` (iOS 10+) `[BCD]`.
- Coalesced/predicted iOS 18.2+; coalesced **https only**. On mode A expect roughly frame-rate pen samples (UNVERIFIED).
- Pencil hover (M2+ iPads, iPadOS 16.1+): `pointermove` with `pointerType:'pen'`, `buttons===0`; `(hover:hover)` media query may not report it. UNVERIFIED (third-party reports).
- Palm rejection: OS does the main work; additionally, while a pen is down (and ~500 ms after) ignore `touch`, and send `cancel` to the host for touches already down.
- Scribble/gesture stealing: symptoms are lost/truncated quick strokes. Keep non-passive `preventDefault` on touch events, `touch-action:none`, and treat `pointercancel` as cancel (not a committed up). <https://bugs.webkit.org/show_bug.cgi?id=217430> Residual cases: user turns Scribble off. UNVERIFIED.
- S Pen: standard `pen` pointer with pressure/tilt/hover in Chrome/Samsung Internet; barrel button expected as `buttons&2`, eraser `&32` — UNVERIFIED (Samsung support for these unclear).
- Mouse/trackpad on iPad (13.4+): `pointerType:'mouse'`, hover, `buttons`, right click (`button===2`, call preventDefault on `contextmenu`), `wheel` for scroll. Secondary-click reliability has had regressions (<https://bugs.webkit.org/show_bug.cgi?id=260722>). **No Pointer Lock** on iOS `[BCD]`; Android Chrome 144+, Samsung yes, desktop yes (`unadjustedMovement`: Chrome 88, Safari 18.4, Firefox 152).
```js
function send(e, type){ const r = contentRect();            // letterbox-aware
  const list = (type==='move' && e.getCoalescedEvents && e.getCoalescedEvents()) || [e];
  for (const s of (list.length ? list : [e])) dc.send(encode(type, e.pointerId, e.pointerType,
    (s.clientX-r.x)/r.w, (s.clientY-r.y)/r.h, s.pressure, s.tiltX, s.tiltY, s.buttons)); }
stage.addEventListener('pointerdown', e=>{ stage.setPointerCapture(e.pointerId); send(e,'down'); });
stage.addEventListener('pointermove', e=>send(e,'move'));
stage.addEventListener('pointerup', e=>send(e,'up'));
stage.addEventListener('pointercancel', e=>send(e,'cancel'));
```
Use DataChannel `{ordered:false,maxRetransmits:0}` for moves, reliable ordered for down/up/keys (sequence-number so a late move can't pass an up). iOS 12: Touch Events fallback.

### 5.2 Hardware keyboard
- Use `code` (physical; iOS 10.3+) for shortcuts/games and `key` for text; host maps. `code` correctness for non-US iPad layouts: UNVERIFIED. Listen on `window`, `preventDefault` what you forward. Outside element fullscreen, ordinary keys arrive.
- iPadOS reserves: Cmd+Tab, Cmd+Space, Cmd+H, Globe combos (OS); Cmd+T/N/W/L/R and similar in Safari tabs (reported; <https://github.com/clroot/molcajete/issues/208>). Home Screen app may receive more: UNVERIFIED. Esc: exits fullscreen; some Apple keyboards have no Esc. **Ship an on-screen key bar** (Esc, Tab, Ctrl, Alt, Win/Cmd, Cmd+Tab, Cmd+W …, sticky modifiers).
- Meta keyup is often not delivered for keys pressed with Cmd held (macOS/iOS behaviour) → synthesize releases on Meta up.
- Desktop: `navigator.keyboard.lock()` Chrome/Edge (+fullscreen, https) captures Esc/Alt+Tab-class keys; Safari 26.4+ macOS `requestFullscreen({keyboardLock:'browser'})` https (hold Esc to exit); Firefox: beta. <https://developer.mozilla.org/en-US/docs/Web/API/Keyboard/lock>

### 5.3 On-screen keyboard and text
- Summon by focusing a real (not `display:none`, not `readonly`) textarea **synchronously inside a tap**. This exits iPad element fullscreen.
- Android: `keydown` is often `keyCode 229` / `key:"Unidentified"`; read `beforeinput`/`input`, not keydown. `insertCompositionText` is not cancelable (Input Events spec), so diff values.
```html
<textarea id="kb" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false"
  style="position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:.01;font-size:16px"></textarea>
```
```js
const PAD = '\u200b'.repeat(8); let prev = PAD, composing = false;
const reset = () => { kb.value = prev = PAD; kb.setSelectionRange(PAD.length, PAD.length); };
function flush(){ const cur = kb.value; let i = 0; while (i < prev.length && i < cur.length && prev[i] === cur[i]) i++;
  const del = Array.from(prev.slice(i)).length, ins = cur.slice(i);
  if (del || ins) ctl.send(JSON.stringify({t:'text', del, ins})); prev = cur; }
kb.addEventListener('focus', reset);
kb.addEventListener('compositionstart', () => composing = true);
kb.addEventListener('compositionend', () => { composing = false; flush(); reset(); });
kb.addEventListener('input', () => { flush(); if (!composing) reset(); });  // live preview via diff
kb.addEventListener('keydown', e => { if (e.isComposing || e.keyCode === 229 || e.key === 'Unidentified') return;
  if (e.key.length > 1) { e.preventDefault(); sendKey(e); } });            // Enter, arrows, Backspace…
```
`del` counts code points, not grapheme clusters; test emoji/CJK. Keyboard inset: `visualViewport.height`; `interactive-widget` in Safari from 27.3, `navigator.virtualKeyboard` Chromium+https.

## 6. Pixel size and refresh
- iOS: `screen.width/height` are CSS points and have historically **stayed portrait-oriented** regardless of rotation (verify on 27); use min/max with `matchMedia('(orientation:landscape)')`. iPadOS UA says Macintosh.
- `devicePixelRatio` does not change on pinch zoom in iOS before 26.4 `[BCD]`. Android/Windows DPR is fractional.
- Physical ≠ `screen × dpr` on downsampled panels (iPhone Plus/mini, iPad "More Space"/Display Zoom): the web cannot read the panel. Target the **backing store** (CSS × dpr); it is what the compositor draws into.
- Compute from the stage box, not `screen`:
```js
function ideal(){ const r = stage.getBoundingClientRect(), d = devicePixelRatio || 1;
  return { w: Math.round(r.width*d) & ~1, h: Math.round(r.height*d) & ~1,   // even for 4:2:0
           scale: d, fps: measuredRafHz }; }                                // host: mode w×h, UI scale d
new ResizeObserver(es => { const b = es[0].devicePixelContentBoxSize; /* exact on Chromium/Firefox; not Safari */ }).observe(stage); // iOS 13.4+
function watchDpr(){ matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', ()=>{ report(); watchDpr(); }, {once:true}); }
addEventListener('resize', debounce(report, 250)); visualViewport && visualViewport.addEventListener('resize', debounce(report, 250));
addEventListener('orientationchange', () => setTimeout(report, 300));       // iOS reports stale sizes briefly
```
Clamp to the decoder's limits (old iPads: ≤1080p H.264) and let the user pick native / balanced / fast.
- **ProMotion:** Safari caps page rendering (rAF, likely event delivery) near 60 Hz by default; users can turn off the "Prefer Page Rendering Updates near 60fps" feature flag (<https://bugs.webkit.org/show_bug.cgi?id=173434>). Whether `<video>` presents a 120 fps WebRTC stream at 120 Hz: **UNVERIFIED**. Default to 60 fps on iOS.

## 7. Low-latency rendering
- Use `<video srcObject>` (hardware decode + direct compositing; keeps device awake; works in mode A). Canvas copy adds work and often a frame. WebCodecs path only in https, not worth it for v1 (iOS full from 26.0, video-only from 16.4 <https://caniuse.com/webcodecs>).
- `requestVideoFrameCallback`: iOS 15.4, Chrome 83, Samsung 13, Firefox 132 `[BCD]` — stats/latency only.
- Jitter buffer:
```js
for (const r of pc.getReceivers()) {
  if ('jitterBufferTarget' in r) r.jitterBufferTarget = 0;        // ms; Chrome 124, Firefox 115, Safari 27
  else if ('playoutDelayHint' in r) r.playoutDelayHint = 0;       // s; non-standard, older Chromium
}
```
  Older Safari: nothing; the sender controls latency (no B-frames, zero playout-delay). <https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpReceiver/jitterBufferTarget>. `latencyHint` belongs to AudioContext/WebCodecs decoder config, not `<video>`.
- No controls: omit `controls`; `playsinline`; `disablePictureInPicture` (iOS 13.4, Chrome); `disableRemotePlayback`; put a transparent input layer over the video (`video{pointer-events:none}`); never fullscreen the video element. iOS <10 irrelevant.
- `video{width:100%;height:100%;object-fit:contain;background:#000}`; recompute the content rect for input mapping from `videoWidth/Height`.
- Crisp text: **send native backing-store resolution** so scaling is 1:1. `image-rendering:pixelated` (iOS 10, Chrome 41) only for exact integer scales; at non-integer it makes uneven glyphs — leave `auto`. Effect on `<video>` in Safari: UNVERIFIED.
- Set `contentHint`/degradation preference on the sender (`maintain-resolution`) for text.

## 8. QR pairing flow
- Put secrets in the fragment (`http://192.168.1.20:8080/#k=…`): never sent to the server. Read it, keep in storage, `history.replaceState` — but keep it if the user still needs to Add to Home Screen. Camera-app preservation of fragments: expected, UNVERIFIED.
- Chrome "Always Use Secure Connections" (default since Chrome 154, public sites only) exempts private IPs and non-unique names incl. `.local` `[SRC]` (`net::IsHostnameNonUnique` in <https://github.com/chromium/chromium/blob/main/chrome/browser/ssl/https_upgrades_interceptor.cc>). Users with strict mode (all sites / Advanced Protection) get a click-through warning.
- WebKit's automatic upgrade skips IP literals and localhost (`ShouldUpgradeLocalhostAndIPAddress::No`) `[SRC]` <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/platform/network/ResourceRequestBase.cpp>. `.local` names are not IPs and may be tried as https first (then fall back). Safari's optional "Not Secure Connection Warning" shows an interstitial. Safari app-level behaviour: UNVERIFIED. <https://lapcatsoftware.com/articles/2024/12/1.html>
- **Never serve a self-signed https** (warning wall; no SW/PWA benefit on iOS). And don't answer :port with TLS garbage: an https-first attempt must fail fast (RST/close) so fallback happens.
- "Not connected to Internet"/can't open: usually guest/AP isolation, VPN/iCloud Private Relay, different subnet, host firewall, or (non-Safari iOS) Local Network permission off; Android may route over mobile data if Wi-Fi has no internet. Exact Safari error strings: UNVERIFIED. Show these as troubleshooting next to the QR.
- `.local`: iOS/iPadOS/macOS native; Android **12+** system resolver (<https://source.android.com/docs/core/ota/modular-system/dns-resolver>), unreliable on older and some OEMs; Windows 10/11 and Chrome generally resolve, corporate networks may not (UNVERIFIED). **Encode the IP in the QR**, offer `.local` only as a secondary stable bookmark.

## 9. Oldest targets and syntax

| Family | Practical floor | Syntax | Caveats |
|---|---|---|---|
| iOS/iPadOS | **12.2+** (12.5.x: iPad Air 1, mini 2/3, iPhone 6) | **ES2017** | No Pointer Events, ResizeObserver, dvh, rVFC, WebCodecs, Wake Lock; `webkit` fullscreen; `constant/env` ok; H.264 (VP8 12.2+, UNVERIFIED) |
| iPadOS 15/16 | mini 4/Air 2; iPad 5 | ES2017–2020 | Wake Lock in tab only 16.4+ |
| Android Chrome | **Chrome 80+** comfortable; Chrome 138 is last for Android 8/9 (139+ needs Android 10); 119 last for Android 7 (UNVERIFIED) | ES2017 | |
| Samsung Internet | 10+ | ES2017 | |
| Fire Silk | Chromium-based; versions per device UNVERIFIED | ES2017 | feature-detect; test a Fire HD 8 |
| Firefox | ESR 115+ (UNVERIFIED as need) | ES2017 | no WebCodecs on Android |
| Desktop Chrome/Edge/Safari | evergreen; Safari 14+, Chrome 90+ | ES2017 | |

Ship **one ES2017 bundle, classic `<script defer>`** (`esbuild --target=es2017,safari12,chrome64`). Transpiles away `?.`/`??` (Safari 13.1) and class fields; does **not** polyfill APIs. Avoid: CSS `aspect-ratio` (15), flex `gap` (14.5), `inset` (14.5 — use top/left/right/bottom on old), `globalThis` pre-12.2, object spread pre-11.3 (transpiled), `MediaQueryList.addEventListener` (14; use `addListener`), `new EventTarget()` (14). `AbortController` doesn't abort fetch before 12.2 `[BCD]`.

## Do this
- [ ] Two modes, feature-detected; mode A must work with only WebRTC + WS + Pointer/Touch + `<video>`.
- [ ] Mode B: public `wss` signaling + P2P; optional direct `ws://IP` only as Chrome LNA enhancement.
- [ ] Desktop sends real IP ICE candidates; resolves mDNS candidates.
- [ ] iPad/iPhone: onboarding for **Add to Home Screen**; don't auto-enter element fullscreen; warn what Safari will do if the user chooses it.
- [ ] Android/desktop: `requestFullscreen({navigationUI:'hide'})` from a tap; orientation lock; resume chip.
- [ ] `<video autoplay muted playsinline>` + tap-to-start fallback; sound behind a button.
- [ ] Rely on the stream to hold the screen; add Wake Lock when secure; no NoSleep hack unless testing demands.
- [ ] Heartbeat + resume recipe (§4); release all keys/buttons on hide/blur/disconnect (both ends).
- [ ] Pointer Events with Touch fallback; `preventDefault` non-passive; pen-priority palm rejection; unreliable channel for moves.
- [ ] Key bar for reserved keys; hidden-textarea diff input for soft keyboards.
- [ ] Report stage CSS size × dpr (even), debounce; host creates matching mode and UI scale.
- [ ] `jitterBufferTarget=0` where present; default 60 fps.
- [ ] QR = `http://<IP>:port/#token`; troubleshooting list; no self-signed TLS.
- [ ] ES2017 single bundle; test matrix: iPadOS 12, iPadOS 27 (+Pencil hover, Magic Keyboard), iPhone, Android 9 & 14+ (S Pen), Fire HD, desktop.

### Device tests that decide design (all UNVERIFIED here)
1. iPad fullscreen: phishing alert on taps; letter keys with hardware keyboard.
2. Home Screen app over plain http (iPadOS 12, 18, 27): standalone? fragment kept? keyboard shortcuts received?
3. Muted WebRTC video alone preventing auto-lock (iOS 12/16/27).
4. Lock 5 s / 5 min: what survives.
5. Pencil sample rate and hover on http vs https; Scribble stroke loss.
6. iOS ICE with no getUserMedia and `iceServers: []`.
