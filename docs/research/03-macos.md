# macOS: virtual displays, input injection, permissions, USB, CI

Researched 2026-12-26 from source and docs. **Nothing here was run on a Mac.** All snippets are untested.
**UNVERIFIED** = from memory, a single anecdote, or inference.

## 0. Version landscape

- Current: **macOS 27 "Golden Gate"** (Sep 14 2026). Latest is **27.3.1** (Dec 21 2026). Maintained: 26.7.5, 15.8.5, 14.8.10. <https://support.apple.com/en-us/100100>
- 27.3 (Dec 14): <https://developer.apple.com/documentation/macos-release-notes/macos-27_3-release-notes>
  - Splits "Device Control and Data Access" (the 27.0 name of Accessibility) into **System & App Protection Override** and **Accessibility**. It adds a transparency indicator when an app controls another app using the former. "All app permissions previously granted by users remain in effect".
  - Which of the two `CGEventPost` now needs: **UNVERIFIED** (write-ups disagree, e.g. <https://wojciechkulik.pl/blog/macos-27-3-new-accessibility-permission-warning-is-beyond-ridiculous/>). Do not hardcode the pane name in UI text.
- 27 is Apple Silicon only, and Rosetta is not automatically restored on upgrade. 28 drops Intel apps. Ship arm64, or universal if you want Intel Macs on 13 to 26.
- 27 adds touch input on Mac (touchscreen MacBook Pro). No public injection API for it was found.

```sh
swiftc -O -target arm64-apple-macos13  *.swift -import-objc-header CGVirtualDisplayPrivate.h -o h.arm64
swiftc -O -target x86_64-apple-macos13 *.swift -import-objc-header CGVirtualDisplayPrivate.h -o h.x86_64
lipo -create h.arm64 h.x86_64 -output xrra-helper && codesign -f -s - -i dev.xrra.helper xrra-helper
```

## 1. CGVirtualDisplay (private, CoreGraphics)

No public header, no entitlement needed for a non-sandboxed app (opendisplay's entitlements file is an empty dict). Not App Store safe.

Sources:
- Chromium: <https://chromium.googlesource.com/chromium/src/+/main/ui/display/mac/test/virtual_display_util_mac.mm>
- DeskPad: <https://github.com/Stengo/DeskPad/blob/main/DeskPad/CGVirtualDisplayPrivate.h>
- KhaosT: <https://github.com/KhaosT/CGVirtualDisplay>
- FluffyDisplay (Apache-2.0): <https://github.com/tml1024/FluffyDisplay>
- opendisplay (**GPL-3.0**, best reference; do not copy code): <https://github.com/peetzweg/opendisplay>
- Electron test addon: <https://github.com/electron/electron/blob/main/spec/fixtures/native-addon/virtual-display/src/VirtualDisplayBridge.m>
- waterkit (handles 27): <https://github.com/water-rs/waterkit/blob/main/platform/automation/src/display.rs>
- go-macos (BSD-3, good lifecycle notes): <https://github.com/go-macos/virtualdisplay>
- BetterDisplay is closed source.

### Declarations (merged from Chromium, DeskPad and FluffyDisplay)

```objc
#import <CoreGraphics/CoreGraphics.h>
@class CGVirtualDisplayDescriptor, CGVirtualDisplaySettings;

@interface CGVirtualDisplayMode : NSObject
@property(readonly) unsigned int width;          // POINTS
@property(readonly) unsigned int height;         // POINTS
@property(readonly) double refreshRate;
// Chromium declares `id transferFunction`; waterkit checks the runtime encoding: it is uint32 (13.3+)
@property unsigned int transferFunction;          // waterkit calls -setTransferFunction:
- (instancetype)initWithWidth:(unsigned int)w height:(unsigned int)h refreshRate:(double)hz;
- (instancetype)initWithWidth:(unsigned int)w height:(unsigned int)h refreshRate:(double)hz
             transferFunction:(unsigned int)tf;  // 13.3+
@end

@interface CGVirtualDisplaySettings : NSObject
@property(strong) NSArray<CGVirtualDisplayMode*>* modes;
@property unsigned int hiDPI;                    // 0 or 1
@property unsigned int rotation;                 // exists; effect UNVERIFIED
// waterkit also uses -setIsReference:(BOOL) (HDR reference), encoding-checked
@end

@interface CGVirtualDisplayDescriptor : NSObject
@property(strong) dispatch_queue_t queue;        // DeskPad calls -setDispatchQueue: instead
@property(copy)   NSString* name;
@property unsigned int vendorID, productID, serialNum;  // Chromium also lists serialNumber
@property unsigned int maxPixelsWide, maxPixelsHigh;    // PIXELS
@property CGSize sizeInMillimeters;
@property CGPoint redPrimary, greenPrimary, bluePrimary, whitePoint;
@property(copy) void (^terminationHandler)(id, id);
@end

@interface CGVirtualDisplay : NSObject
@property(readonly) CGDirectDisplayID displayID;
@property(readonly) unsigned int vendorID, productID, serialNum, maxPixelsWide, maxPixelsHigh, hiDPI, rotation;
@property(readonly) NSString* name;
@property(readonly) NSArray* modes;
@property(readonly) CGSize sizeInMillimeters;
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor*)d;   // nil = refused
- (BOOL)applySettings:(CGVirtualDisplaySettings*)s;                  // NO = refused
@end
```
Because the API is private, look up classes and selectors at runtime (`objc_getClass`, `respondsToSelector:`) and fail cleanly.

### Creation sequence (main thread, running run loop)

```swift
let d = CGVirtualDisplayDescriptor()
d.queue = DispatchQueue.main              // go-macos advises a serial queue; DeskPad uses main
d.name = "Xrra iPad"
d.vendorID = 0x5852                       // MUST be non-zero (Chromium: "macOS 14 expects a non-zero vendorID")
d.productID = 1
d.serialNum = stableSerialForThisClient   // unique per simultaneous display, stable per client
d.maxPixelsWide = 8192; d.maxPixelsHigh = 8192   // immutable: cover rotation and resizes
d.sizeInMillimeters = CGSize(width: 208, height: 96)       // see below
d.whitePoint = CGPoint(x: 0.3125, y: 0.3291); d.redPrimary = CGPoint(x: 0.6797, y: 0.3203)
d.greenPrimary = CGPoint(x: 0.2559, y: 0.6983); d.bluePrimary = CGPoint(x: 0.1494, y: 0.0557)
d.terminationHandler = { _, _ in /* system killed it: recreate */ }
guard let display = CGVirtualDisplay(descriptor: d) else { fail() }

let s = CGVirtualDisplaySettings()
s.hiDPI = 1
s.modes = [CGVirtualDisplayMode(width: 1180, height: 820, refreshRate: 60)]  // POINTS -> 2360x1640 px
guard display.apply(s) else { fail() }
// then: poll until online (CGGetOnlineDisplayList), un-mirror, select the @2x mode, position
```

- **HiDPI: modes are points, `maxPixels*` are pixels.** Chromium: `initWithWidth:(hiDPI ? width / 2 : width) height:(hiDPI ? height / 2 : height) refreshRate:60`.
- `hiDPI=1` only *advertises* Retina modes; the display can come up at 1x. Select the mode yourself:
```swift
let opts = [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
let m = (CGDisplayCopyAllDisplayModes(id, opts) as? [CGDisplayMode])?
    .first { $0.width == 1180 && $0.pixelWidth == 2360 }
// CGBeginDisplayConfiguration -> CGConfigureDisplayWithDisplayMode(cfg, id, m, nil) -> Complete
```
- opendisplay re-checks this in a loop: macOS can restore a stale saved mode seconds later, and refuses some very small @2x modes.
- **Runtime resize or rotation**: build new settings with swapped or new point size and call `applySettings` again. No recreate, provided the pixel size fits `maxPixels*` (opendisplay issue 142: portrait inside landscape bounds makes apply return NO).
- **sizeInMillimeters** sets the PPI macOS believes, which drives 1x vs 2x. Chromium uses `25.4 * px / ppi`, HiDPI from 200 dpi. opendisplay's measurements (<https://github.com/peetzweg/opendisplay/issues/479>):
  - "macOS 26.1 never brings a virtual display online when the declared area is under roughly 160 cm² and the descriptor reserves more than about 2,000 pixels per axis"
  - "macOS 27 ignores a declared width under about 166 mm (it assumes 72 dpi) and starts the display at 1x below about 147 pixels per inch of declared width"
  - They use 208x96 mm landscape and 175x380 mm portrait.
- **Large displays**: WindowServer may refuse a big display at creation yet accept it later. opendisplay creates at up to 3200x1800 px, then applies the real size.
- **Refresh > 60 Hz**: modes of 120 Hz and more are accepted. SimpleDisplay (<https://github.com/SamuelRioTz/SimpleDisplay>) claims up to 240 Hz, ~488 observed on M1. Older reports say 60 cap; BetterDisplay's maintainer says reported 120 is not necessarily delivered. **Delivery UNVERIFIED; default 60.** For capture at 60, opendisplay sets SCK `minimumFrameInterval` to 1/120 (1/60 gave ~51 fps).
- **HDR**: waterkit: "`CGVirtualDisplayMode.transferFunction` value that enables HDR (EDR headroom 5.0; 10.0 with `isReference = YES`)", value `1`. SDR: omit. **UNVERIFIED** by us.
- **Max count**: undocumented. go-macos measured 6 at once. Limit **UNVERIFIED**.
- **Identity**: macOS keys saved arrangement and mode on (vendorID, productID, serialNum) and writes a ColorSync profile per identity. Keep it stable per client.
- Color: **capture** uses normal ScreenCaptureKit / Electron `desktopCapturer`; nothing special.

### Lifetime

- Releasing the object removes the display, **asynchronously** (hundreds of ms to seconds).
- **Process exit or crash removes it**; no phantom display (go-macos, measured 26.6.2). So the helper must stay alive while streaming. Make it exit on stdin EOF so it cannot outlive Electron.
- go-macos also reports: if the display's mode was ever changed with CG APIs, releasing may NOT remove it until the process exits. opendisplay changes modes and relies on release, so behavior may vary. Robust choice: **one helper process per display, remove by exiting**.
- go-macos: a process that queried displays *before* creating one may get NULL from mode APIs for the new display. Another reason for a fresh process.

### Known breakages

| macOS | Issue | Mitigation |
|---|---|---|
| 14+ | vendorID 0 refused; concurrent displays need distinct serials (Chromium) | as above |
| all | creation fails or serial lingers right after removal | retry (opendisplay: 8x, 2 s apart) |
| all | user picks "Stop Extending": saved state means that identity never comes online (issues #206, #221) | fall back to another serial/productID |
| 15.7, 26.5 | display never listed in SCShareableContent (opendisplay #142) | timeout and recreate |
| 26.7 | `initWithDescriptor:` nil from duplicate identity (<https://github.com/water-rs/waterkit/issues/418>) | unique serial; log subsystem `com.apple.VirtualDisplay` |
| 27.x | display registers but stays offline until user answers Extend/Mirror alert (<https://github.com/Pinvou/pinvou-agent/pull/914>, 27.3, anecdotal) | wait ~25 s; waterkit clears `SLSConfigureDisplayIndependentOutput(cfg,id,0)`, else `[[SLWindowMirroringManager shared] extend:@(id)]` (both private) |
| 27.2 | on a built-in-only Mac the virtual display can become main and mirror the built-in (trycua/cua #9185, search snippet, **UNVERIFIED**) | un-mirror and pin the old main at (0,0) |
| any headless | macOS's fallback display (model `'virt'`) vanishes when yours appears, and yours becomes main | waterkit creates a stand-in first |
| sleep/lock | display sleep can tear the display down | hold a sleep assertion; recreate on wake |

## 2. Position and mirroring

```swift
func configure(_ body: (CGDisplayConfigRef) -> CGError) -> Bool {
    var c: CGDisplayConfigRef?
    guard CGBeginDisplayConfiguration(&c) == .success, let cfg = c else { return false }
    guard body(cfg) == .success else { CGCancelDisplayConfiguration(cfg); return false }
    return CGCompleteDisplayConfiguration(cfg, .forSession) == .success
}
// un-mirror (also do it for any display whose CGDisplayMirrorsDisplay == id)
_ = configure { CGConfigureDisplayMirrorOfDisplay($0, id, kCGNullDirectDisplay) }
// place right of main, global point coordinates, top-left origin
let main = CGDisplayBounds(CGMainDisplayID())
_ = configure { CGConfigureDisplayOrigin($0, id, Int32(main.maxX), Int32(main.minY)) }
```
- Mirror on purpose: `CGConfigureDisplayMirrorOfDisplay(cfg, id, CGMainDisplayID())`.
- `.permanently` is rejected for un-mirroring a virtual display (`kCGErrorIllegalArgument`); use `.forSession`.
- `CGDisplayIsInMirrorSet` returns -1 for unknown ids: compare `== 1`.
- After a mode change, wait until `CGDisplayBounds` shows the new size before setting the origin.
- `CGConfigureDisplayFadeEffect` returns NotImplemented (opendisplay), so reconfiguration flashes; batch changes.
- Save the user's chosen origin and restore it.

## 3. CGDirectDisplayID and Electron ids

They are the same number.
- Chromium `ui/display/mac/screen_mac.mm`: `CGDirectDisplayID display_id = [screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue]; Display display(display_id, ...)`
- Electron `shell/browser/api/electron_api_desktop_capturer.cc`: `// On Mac, the IDs across the APIs match. source.display_id = base::NumberToString(source.media_list_source.id.id);`

```js
// helper prints {"displayID": 724482}
const d = screen.getAllDisplays().find(d => d.id === displayID)   // wait for 'display-added'
const src = (await desktopCapturer.getSources({ types: ['screen'] }))
  .find(s => s.display_id === String(displayID))
```
Electron `bounds` are points; multiply by `scaleFactor` for pixels.

## 4. Input injection (CGEvent)

References: <https://github.com/peetzweg/opendisplay/blob/main/Mac/InputInjector.swift>, <https://github.com/enigo-rs/enigo/blob/main/src/macos/macos_impl.rs>, <https://github.com/noah-nuebling/mac-mouse-fix> (MMF License).

### Mouse

```swift
let src = CGEventSource(stateID: .hidSystemState)   // nil source breaks menu tracking (opendisplay)
let b = CGDisplayBounds(displayID)                  // points
let p = CGPoint(x: b.minX + nx * b.width, y: b.minY + ny * b.height)
let e = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: p, mouseButton: .left)!
e.setIntegerValueField(.mouseEventClickState, value: clicks)  // 1, 2, 3; same on the matching Up
e.post(tap: .cghidEventTap)
```
Move = `.mouseMoved`; drag = `.leftMouseDragged` (required while held). You must count clicks yourself (`NSEvent.doubleClickInterval` plus a distance radius).

### Scrolling with phases

```swift
let s = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)!
s.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)   // field 88
s.setIntegerValueField(.scrollWheelEventScrollPhase, value: ph)   // 99: Began1 Changed2 Ended4 Cancelled8 MayBegin128
s.setIntegerValueField(.scrollWheelEventMomentumPhase, value: m)  // 123: None0 Begin1 Continue2 End3
s.location = p; s.post(tap: .cghidEventTap)
```
Deltas are in points: divide client pixels by the scale. Fully trackpad-like behavior (swipe back, rubber banding) also uses companion gesture events (mac-mouse-fix `GestureScrollSimulator.m`).

### Pen pressure and tilt

Order: proximity-enter, then mouse down/drag/up carrying tablet-point data, then proximity-leave. Apps such as drawing tools learn pointer type from proximity.

```swift
// proximity
let pr = CGEvent(source: src)!; pr.type = .tabletProximity; pr.flags = .maskNonCoalesced
for (f, v): (CGEventField, Int64) in [
  (.tabletProximityEventVendorID, 0x0D15), (.tabletProximityEventTabletID, 0x0101),
  (.tabletProximityEventPointerID, 0x0D02), (.tabletProximityEventDeviceID, 424242),
  (.tabletProximityEventSystemTabletID, 0), (.tabletProximityEventVendorPointerType, 0x0802),
  (.tabletProximityEventCapabilityMask, 0x05C7),
  (.tabletProximityEventPointerType, entering ? 1 : 0),     // 1 pen (eraser is 3, UNVERIFIED)
  (.tabletProximityEventEnterProximity, entering ? 1 : 0)] { pr.setIntegerValueField(f, value: v) }
pr.post(tap: .cghidEventTap)
// point: an ordinary mouse event plus
e.setIntegerValueField(.mouseEventSubtype, value: 1)              // tabletPoint
e.setIntegerValueField(.tabletEventDeviceID, value: 424242)       // match proximity
e.setDoubleValueField(.mouseEventPressure, value: pressure)       // 0...1
e.setIntegerValueField(.tabletEventPointPressure, value: Int64(pressure * 65535)) // set as integer
e.setDoubleValueField(.tabletEventTiltX, value: tx)               // -1...1
e.setDoubleValueField(.tabletEventTiltY, value: ty)
e.setDoubleValueField(.tabletEventRotation, value: twist)
e.setIntegerValueField(.mouseEventClickState, value: clicks)      // not filled in for you
```
Tilt from iPad azimuth/altitude (opendisplay): `mag = (π/2 - alt)/(π/2); tx = sin(az)*mag; ty = cos(az)*mag`. From web `tiltX/Y` degrees: `/90` (sign of Y: **UNVERIFIED**).

Weylus (<https://github.com/H-M-H/Weylus>) does **no** pressure, tilt or touch on macOS: it uses `autopilot` for mouse and line scroll (`src/input/autopilot_device.rs`). Its uinput path is Linux only.

### Keyboard

```swift
let k = CGEvent(keyboardEventSource: src, virtualKey: keycode, keyDown: true)!
k.flags = [.maskCommand, .maskShift]; k.post(tap: .cghidEventTap)
// text:
let t = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true)!
t.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u)  // then the same with keyDown: false
```
- Chunk text at **20** UTF-16 units; longer strings are truncated (enigo issue 68). Strings starting with newline/tab fail silently (enigo 260): send those as keys.
- CGEvent.h: apps "may ignore the Unicode string" and translate the virtual keycode. So use keycodes for shortcuts, unicode only for text.
- Send modifier key down/up and also set `flags` on every event.
- Map DOM `KeyboardEvent.code` to macOS virtual keycodes (physical keys), not `key`.
- Media keys need an `NSEvent` of type `.systemDefined` (enigo).

### Multi-touch and gestures

- **No public API injects real multi-touch.** Virtual HID digitizers need DriverKit entitlements (not available without a paid account; **UNVERIFIED**). Whether a CGVirtualDisplay can receive direct touch on macOS 27: **UNVERIFIED**.
- Two-finger pan: pixel scroll with phases.
- Pinch, simple and public: Cmd + `+`/`-`, or scroll with Ctrl/Cmd where the app supports it.
- Pinch, private: gesture events built from undocumented fields, used by opendisplay `MacReceiver/PortalInjector.swift` and mac-mouse-fix `TouchSimulator.m`:
```
type 29 (gesture): field55=29, field110=8 (zoom) | 5 (rotate), field132=phase, field113=magnification | field114=rotation
```
```swift
let g = CGEvent(source: nil)!
for (n, v): (UInt32, Double) in [(55, 29), (110, 8), (132, phase), (113, delta)] {
    g.setDoubleValueField(CGEventField(rawValue: n)!, value: v)
}
g.post(tap: .cghidEventTap)
```
These can break with any release. mac-mouse-fix notes that macOS 27 ignores these fields for **dock swipes** and needs an attached IOHIDEvent.

## 5. Permissions (TCC), signing, network

| Need | Permission | Check | Request |
|---|---|---|---|
| Capture | Screen & System Audio Recording | `CGPreflightScreenCaptureAccess()`; `systemPreferences.getMediaAccessStatus('screen')` | `CGRequestScreenCaptureAccess()`, or call `desktopCapturer.getSources` |
| Inject | Accessibility (27: see §0) | `AXIsProcessTrusted()`, `CGPreflightPostEventAccess()` | `AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt: true])`, `CGRequestPostEventAccess()`, `systemPreferences.isTrustedAccessibilityClient(true)` |

- All the CG calls are 10.15+. Without permission posted events are silently dropped.
- Creating a virtual display needs neither.
- **Attribution**: a helper spawned by Electron is attributed to the app (its "responsible process"), so the app's grants and name apply (<https://www.qt.io/blog/the-curious-case-of-the-responsible-process>). Spawn normally; do not disclaim responsibility or launch through `open`/launchd. In development the Terminal or IDE is responsible instead (Electron `desktop-capturer.md`). Helper-specific attribution on 27.3: **UNVERIFIED**.
- After a grant, Screen Recording needs an app relaunch. opendisplay polls every 2 s. It measured on 27.2.1 that `AXIsProcessTrusted()` "keeps reading true after the permission is taken away"; probe with a throwaway `CGEvent.tapCreate`.

### Ad-hoc signing: grants break on every update

TN3127 (<https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements>): ad-hoc code "has a DR but it's tied to that specific version of the code ... macOS can't reliably track the identity of the code."
- Effect: after each update the toggle may still look on but no longer applies. Tell users to remove and re-add, or run `tccutil reset ScreenCapture <bundleid>; tccutil reset Accessibility <bundleid>`.
- **Recommended workaround**: sign all releases with one long-lived **self-signed code-signing certificate** kept in GitHub secrets. The designated requirement then pins identifier plus certificate. Several projects report this (e.g. <https://github.com/jonocodes/deckd/issues/194>). **UNVERIFIED** by us. It does not help Gatekeeper.
- electron-builder: `mac.identity: "-"` = ad-hoc; it needs library validation disabled with hardened runtime.

### Screen recording re-prompt

Sequoia moved from weekly to monthly (<https://9to5mac.com/2024/08/14/macos-sequoia-screen-recording-prompt-monthly/>), and 15.1 made it rarer (<https://9to5mac.com/2024/10/07/macos-sequoia-screen-recording-popups/>). The exemption entitlement needs Apple approval. Exact cadence on 26/27: **UNVERIFIED**. Expect it and handle capture failure.

### Local Network privacy (15+)

TN3179 (<https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy>):
- "Listening for and accepting incoming TCP connections": **no prompt**. Incoming unicast UDP: no.
- Prompts: outgoing TCP to LAN, outgoing UDP, multicast/broadcast (**mDNS/Bonjour**). WebRTC ICE sends UDP to LAN peers, so **expect the prompt**.
- Add `NSLocalNetworkUsageDescription` (and `NSBonjourServices` if advertising). Helpers are attributed to the app.
- Apple recommends an Apple-issued identity; ad-hoc behavior across updates **UNVERIFIED**. Settings can reset entries only from 27.2.
- The separate Application Firewall "accept incoming connections?" prompt may appear for unsigned apps when the firewall is on: **UNVERIFIED**.

### Gatekeeper (un-notarized)

<https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unknown-developer-mh40616/mac>: try to open; System Settings > Privacy & Security > Security > **Open Anyway** (offered for about an hour); enter password.
- Control-click > Open no longer bypasses since Sequoia (**UNVERIFIED**, memory).
- Terminal alternative: `xattr -dr com.apple.quarantine /Applications/Xrra.app` (**UNVERIFIED**, memory).
- Apple Silicon requires at least an ad-hoc signature; sign the whole bundle and the helper.
- Homebrew disables casks that fail Gatekeeper as of Sep 2026 (<https://brew.sh/2025/11/12/homebrew-5.0.0/>), so the official cask repo is not an option.

## 6. Prevent sleep

```js
const id = powerSaveBlocker.start('prevent-display-sleep')  // powerSaveBlocker.stop(id)
```
Chromium `power_save_blocker_mac.cc` maps it to `IOPMAssertionCreateWithName(kIOPMAssertionTypeNoDisplaySleep)`; `'prevent-app-suspension'` maps to `NoIdleSleep`. Swift equivalent in the helper:
```swift
import IOKit.pwr_mgt
var a = IOPMAssertionID(0)
IOPMAssertionCreateWithName(kIOPMAssertionTypeNoDisplaySleep as CFString,
  IOPMAssertionLevel(kIOPMAssertionLevelOn), "Xrra streaming" as CFString, &a)
```
Neither covers lid close or the user locking the screen (**UNVERIFIED** for lid). Detect lock via `CGSessionCopyCurrentDictionary()["CGSSessionScreenIsLocked"]` and pause.

## 7. Wired connections

### iPad/iPhone to Mac
| Path | Status |
|---|---|
| Mac **Internet Sharing** to "iPad USB" / "iPhone USB", then Safari to the Mac's IP or `.local` | Documented feature (<https://support.apple.com/guide/deployment/set-up-a-shared-internet-connection-dep38ff24bed/web>, <https://support.airserver.com/support/solutions/articles/43000596248-can-i-share-my-ipad-iphone-via-a-cable-to-airserver->). Safari reaching an HTTP server this way: **UNVERIFIED**. `192.168.2.1` as host address: **UNVERIFIED** |
| Automatic USB NCM interface, no setup | iOS 17+ creates a USB Ethernet interface with IPv6 link-local on the Mac (<https://github.com/doronz88/pymobiledevice3/blob/master/misc/RemoteXPC.md>). It serves Apple's developer services (`remoted`). **Whether Safari can reach a user server over it: UNVERIFIED.** opendisplay skips `anpi*` interfaces: handshakes complete but it cannot carry a stream |
| usbmux (`/var/run/usbmuxd`) | Works and is used by opendisplay, but the **Mac connects to a listening native iOS app**. Useless for Safari |

Test on hardware before promising a wired web client. Also, plain `http://<ip>` is not a secure context: WebCodecs and some other APIs are unavailable there.

### iPad/iPhone to Windows
Personal Hotspot over USB gives the PC an "Apple Mobile Device Ethernet" adapter (driver from Apple Devices/iTunes). It needs a cellular device with hotspot enabled. Subnet `172.20.10.0/28` and the phone reaching a server on the PC: **UNVERIFIED**. A Wi-Fi-only iPad cannot do this (**UNVERIFIED**, memory). Windows Mobile Hotspot over Wi-Fi is the reliable fallback.

### Android
- `adb reverse tcp:8443 tcp:8443` (<https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/user/adb.1.md>): the phone opens `http://localhost:8443`, a secure context. Needs USB debugging and adb on the host. **TCP only** (no `udp:` listed), so WebRTC media needs TCP candidates or a WebSocket path.
- USB tethering: real IP link, UDP works, no developer mode, but changes the host's routing and is not a secure context over plain HTTP. macOS has no built-in driver for many Android tethering modes (**UNVERIFIED**).

## 8. GitHub-hosted runners

- Labels (Dec 2026): `macos-latest` = `macos-26` (26.7.3, arm64), `macos-15` (deprecation announced), `macos-26-intel`, `xcode-27`. `macos-14` was retired for Actions arm64 on Nov 2. <https://github.com/actions/runner-images>
- Images pre-grant ScreenCapture, Accessibility and PostEvent to `/bin/bash` and the runner agent, and pre-approve the recurring screen-capture alert for 15+: <https://raw.githubusercontent.com/actions/runner-images/main/images/macos/scripts/build/configure-tccdb-macos.sh>. So a binary run from a bash step normally inherits the grant.
- Evidence VD **works**: waterkit CI runs virtual-display plus ScreenCaptureKit streaming tests on `macos-latest`; issue 418 shows creation succeeding (with occasional nil).
- Evidence **against**: Electron skips these tests: "the GitHub Actions macOS runners lack the permissions/entitlements needed for CGVirtualDisplay to register and position a virtual display" (`spec/api-browser-window.spec.ts`). go-macos says a runner has no window-server session. Runner is headless (the `'virt'` fallback display), so see the stand-in note in §1.
- Verdict: **flaky / UNVERIFIED**. CI: compile, sign, run a `--probe` that reports class availability, and treat actual creation as a non-blocking job. Test for real on hardware.
- ffmpeg-specific evidence: none found.

## Recommended design

1. `xrra-helper` (Swift, universal), one process per virtual display, JSON lines on stdio, exits on EOF. Run `NSApplication.shared` with `.accessory` policy.
2. A second long-lived instance handles input injection (normalized coords + displayID).
3. Capture in Electron with `desktopCapturer`, matched by `display_id`.
4. Stable identity per client, retry and alternate-identity fallback, watchdog for mode/mirroring/online state.
5. Degrade to mirroring an existing display if the private classes are missing.
6. Self-signed stable certificate for releases; permission-repair screen in the app.
