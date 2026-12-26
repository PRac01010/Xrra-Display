# Landscape: "use a tablet/phone/other computer as an extra monitor" (checked 2026-12-26)

Scope: decides the feature list for an open-source, self-hosted product (browser receiver + small desktop host app).

**Reading rules.** `[n]` points to Sources (§5). "?" = not found / unverified. Vendor latency and encryption statements are claims, not measurements. Nothing here was hands-on tested.
**Gaps.** Reddit, G2 and most forum full text were not reachable, so complaints lean on the Apple App Store, Google Play, Trustpilot, GitHub issues and vendor/community forums. Some quotes of GitHub issues and vendor pages were read through a summarising fetch tool; spot-check before quoting externally.

## 1. Feature matrix

### 1a. Platforms and connection

| Product | Host OS | Receiver | Wired / wireless | Extend / mirror | Virtual display / driver | Price model |
|---|---|---|---|---|---|---|
| **Duet Display** [1][2] | Windows 10+, macOS 11+ (legacy build 10.13–10.15) | iPad, iPhone, Android, Mac, PC | USB; wireless needs Air or Pro | Both | Installs host app; driver details ? | See 1c |
| **Luna Display** [6] | macOS 10.13+, Windows 10 1809+ | iPad (iOS 13.1+), Mac | Wi-Fi, USB/Thunderbolt/Ethernet | Extend; headless mode | **Hardware dongle** (USB-C or HDMI) | $89.99 one-time |
| **spacedesk** [8][9][10] | Windows 10/11 (x64, ARM64, 10 x86); **macOS 14.4+ beta** | Android, iOS, Amazon, Windows, **HTML5 (beta)** | USB, Wi-Fi, LAN | Both, plus video wall | Own Windows display driver | Free non-commercial (driver builds expire); paid commercial |
| **Splashtop Wired XDisplay** [13] | Product page: macOS **10.13.6 and below**, Windows 7+ | iOS 7+, Android 4+ | USB | Both | Host agent | ? (listed free). Looks unmaintained: iOS app last updated 2017 |
| **SuperDisplay** [14][15] | Windows 10+ | Android only | USB, Wi-Fi | Both | Windows driver | 3-day trial, about $20 one-time |
| **Apple Sidecar** [16] | macOS 10.15+ | Supported iPads only | USB, wireless (≤10 m) | Both | Built in | Free with hardware; same Apple Account + 2FA |
| **Universal Control** [17] | macOS 12.4+ | Mac / iPadOS 15.4+ | Wireless | **Neither**: shares keyboard/mouse only | Built in | Free |
| **Samsung Second Screen** [18][19] | Windows 10 2004+ with Wireless Display | Galaxy Tab S7+ and some others | Wireless; USB reported experimental [19] | Both | Windows Miracast stack | Free with hardware |
| **Windows Wireless Display (Miracast)** [20][21] | Windows 10/11 | Windows PCs, TVs, adapters | Wi-Fi Direct | Both | Optional feature; needs Wi-Fi + GPU driver support | Free |
| **Deskreen CE** [22][23] | Windows, macOS, Linux | **Any browser** | Wi-Fi/LAN | Mirror or single app window; extend needs a dummy HDMI plug or hand-made virtual output [24] | None | Free, AGPL-3.0; a "Pro" is announced |
| **Weylus** [25] | Windows, macOS, Linux | **Any modern browser** | LAN; USB via `adb reverse` on Android [27] | Mirror; second screen on Linux (X11 virtual output, dummy plug) | None | Free OSS |
| **Sunshine + Moonlight** [29] | Windows, macOS, Linux | Moonlight native clients | LAN, internet | Mirrors a display; no virtual-display setting in docs | None built in | Free OSS |
| **Apollo (+ Artemis)** [30] | Windows, macOS, Linux; **virtual display Windows only** | Moonlight / Artemis | LAN, internet | Extend via SudoVDA | SudoVDA driver, per-client identity | Free, GPL-3.0 |
| **Twomon SE** [31] | Windows 10 1703+ (Mac ?) | iPad (Android version ?) | USB | Both | Host app | $9.99 one-time (iPad) |
| **EasyCanvas** [32] | Windows / Mac ? | iPad, Android tablets | USB, Wi-Fi | Drawing-display focus | Host app | One-time and subscription variants; reviews quote varying prices [32] |
| **OpenDisplay** (newcomer) [33] | macOS 14+, Linux, Windows 10/11 (beta) | Native apps: iOS/iPadOS 15+, Android 5+, Mac, Linux, Windows | USB, Wi-Fi | Extend and mirror | macOS private API `CGVirtualDisplay` | Free, GPL-3.0, no account |
| **Any Display** (newcomer) [34] | macOS, Windows | iPad, iPhone, Android, Mac/PC | USB, Wi-Fi, internet (account) | Both | Virtual display | Free download; limits ? (Play 3.4★, 22 reviews) |

### 1b. Input, quality, security

| Product | Touch / pen / pressure | Max res / fps | HiDPI | Devices | Audio | Remote (WAN) | Encryption |
|---|---|---|---|---|---|---|---|
| Duet | Touch gestures; pen/tablet in paid tiers; users report no stylus over USB on some plans [3] | ? | Claims Retina [2] | ? | ? | Yes (Pro) | Claims 256-bit E2E [2] |
| Luna | Touch; pressure via separate Astropad app [6] | ? (claims 7–25 ms Wi-Fi, 1–4 ms wired) | ? | ? | ? | ? | ? |
| spacedesk | Touch, pen, keyboard; HTML5 viewer: mouse+touch only [11] | HTML5/Windows viewer custom ≤4096×2160 [10]; fps selectable up to viewer refresh [12] | ? | Up to 16 extra displays, but only one HTML5 viewer [10] | Yes | LAN/VPN | **Optional** password + encryption; required for mobile remote keyboard [11] |
| XDisplay | ? | ? | ? | ? | ? | No | ? |
| SuperDisplay | Pressure pen (S Pen) [14] | 60 fps [15] | ? | ? | ? | No | ? |
| Sidecar | Apple Pencil; touch greatly expanded only from iPadOS/macOS 27 [16] | ? | ? | ? | ? | No | ? |
| Samsung | Touch; S Pen ? | Windows display settings | Windows scaling | ? | ? | No | ? |
| Miracast | Depends on receiver (?) | ? | ? | ? | ? | No | ? |
| Deskreen | **View only** (remote control "coming soon") [22] | ? (4K/8K teased) | ? | Multiple viewers [22] | ? | LAN only | Claims E2E [22] |
| Weylus | Mouse/keyboard everywhere; **pressure + tilt and multi-touch on Linux only** | ? | ? | ? | ? | No | **None by default** [25] |
| Sunshine | Via Moonlight; pen support ? | Client-selected | ? | ? | Yes | Yes | LAN **off** by default; WAN "if supported" [29] |
| Apollo | As Moonlight/Artemis | Matches client res + refresh, HDR [30] | ? | Up to 10 virtual displays (SudoVDA, per a fork) [35] | Yes | Yes | As Sunshine (?) |
| Twomon SE | Touch ? | ? | ? | One tablet per PC (developer reply) [31] | ? | No | ? |
| EasyCanvas | Pressure, tilt, palm rejection [32] | ? | ? | ? | ? | No | ? |
| OpenDisplay | Tap, drag, two-finger scroll; no pressure/tilt, right-click on roadmap [33] | HEVC ≤5120×2880; 5K measured ~30 fps, 1440p ~58 fps [33] | Yes, @2x | Multiple | **No** | No | Linux/Windows senders **unencrypted** [33] |
| Any Display | Pressure, tilt, palm rejection (claim) [34] | up to 120 fps (claim) | Yes (claim) | ? | Yes | Yes | Claims AES-256-GCM remote |

### 1c. Duet tiers (live product API, 2026-12-26) [1]

| Tier | Monthly | Annual (per month) | Lifetime | Includes |
|---|---|---|---|---|
| Starter | $3.99 | $2.99 | $149 | **Wired only**, no computer-to-computer |
| Air | $4.99 | $3.99 | $199 | Wired + wireless |
| Pro | $6.99 | $5.99 | $299 | Air + drawing tablet, remote desktop, KM sharing, iOS casting, privacy mode, login-screen connect |
| Business | — | $5/user (5 min) | — | Pro + SSO, management |

No free tier or "Studio" tier in that data; 7-day trial. Older purchase holders complain they were moved to subscriptions [3].

**Also seen, not assessed:** BetterCast (self-described free OSS; only its own blog found) and Lightspan (only its own blog). Astropad Workbench is Mac remote desktop rather than an extra monitor [7].
**Dead/stale (one line each):** Yam Display: last App Store update 2017. iDisplay: last update 2017. Splashtop Wired XDisplay: still listed, but see matrix.

## 2. How they fail (ranked by frequency)

**Method.** Keyword tally over 383 one- and two-star App Store reviews (US+GB, most recent feed) of Duet (169), Wired XDisplay + HD (138), spacedesk iOS (44), EasyCanvas (32) [3][4][5]. Categories overlap, the sample is iOS-only, spans 2015–2026 (XDisplay mostly old), and is a rough signal. Items 5+ are ranked by judgement across GitHub issues and forums.

### F1. Never connects, or drops (~34% of low reviews: 132/383)
- Duet: "Never works first time" (2026-12-21); Mac–iPad "constantly loses connection" (2026-09-29); USB to Windows stopped finding the tablet though "used to work perfectly" (2026-09-28); Pro user: connecting 4–5 s, freezes, disconnects (2026-04-05) [3]. Google Play: works "now and then" after repeated sign-out/in (2026-10-13) [36].
- spacedesk: one user says it works about 1 time in 10; "can't find my main computer" (2025-04) [4].
- XDisplay: endless "trust this computer" loop; mirrors once then never again; host app says iTunes is missing when installed (2025) [5].
- EasyCanvas: "sometimes doesn't connect" on the same Wi-Fi; needed to reset both devices (2026-11-18) [5].
- OpenDisplay: UI says connected, nothing streams; logs suggest reported state ≠ real transport state [37].
- **Design lesson:** show the real link state and *why* it failed; auto-reconnect; offer a fallback path.

### F2. Price surprise and subscription (~29%: 111/383, mostly Duet)
- "Free" app that requires a subscription even for wired use, revealed after sign-up (2026-11-10, 2026-09-15, 2026-01-03) [3].
- One-time buyers later asked to subscribe (2025-04-28, 2026-06-29) [3].
- Trustpilot 3.3/5 from 120 reviews, 30% one-star; charges after cancelling and unanswered refunds (Nov–Dec 2026), alongside many positive support reviews [38].
- SuperDisplay: price reported as a jump after a trial that "stopped working" (2026-12-25) [15].

### F3. Forced account / vendor-server dependency (~12%: 45/383, mostly Duet)
- "YOU EVEN NEED AN ACCOUNT FOR LOCAL WIRED CONNECTIONS NOW" (2026-06-09); "requires a full online account" for USB (2026-02-19) [3].
- "Only works if their services are online": 503 on the website left the app unusable (2026-01-13) [3]. Google Play: without internet it "won't work" (2026-11-30) [36].
- Difficulty deleting accounts (2026-05-22, 2026-02-27) [3].

### F4. Lag, stutter, low fps (~9%: 33/383)
- Duet: "unusable" mouse on Windows (2026-02-22); slow and laggy (2026-10-14); wired fix failed and wireless had input delay (2025-12-09) [3].
- SuperDisplay: smooth on USB, laggy on Wi-Fi (2026-12-02) [15]. XDisplay: high delay above 600p (2025-07-11) [5].
- spacedesk: USB defaulted to 30 fps on one iPhone, "hard to look at" (2026-12-19) [4].
- Samsung: Tab S8+ half-second freeze every few seconds (old, 2022) [39].
- OpenDisplay: Wi-Fi hitches unless AirDrop is restricted (macOS) [33].

### F5. Black screen, virtual-display driver and GPU trouble (~7% black/crash: 28/383; dominant on OSS/driver stacks)
- spacedesk forum: virtual display bound to the iGPU after an NVIDIA update → "connected" but black (fix in 2.2.31); H.264 hardware decode black screen, workaround force software encoding [40][41].
- Apollo #1532 (open): virtual display creation fails on previously working PCs, falls back to the physical screen; suspected GPU driver or Windows updates, unconfirmed [42].
- Luna (Windows) black screen: disable HDR, force integrated GPU; dongle must be on a GPU port and counts against the GPU's display limit [43][44].
- Virtual-Display-Driver tracker: installer shows nothing, "no driver found", Code 31/43, virtual screen becomes main monitor after reboot, real display unusable after quitting Moonlight [45].
- Duet: Windows build disabled all USB ports and rebooted the PC, per one reviewer (2025-10-19) [3]. Duet publishes antivirus-exclusion advice [46].
- Linux: xrandr virtual outputs fail on NVIDIA proprietary drivers, stay black, or confuse KDE [24]; Weylus on Wayland still partial, "Failed to init screen cast" [26].

### F6. Local network blocks it (firewall, client isolation, discovery)
- Weylus: tablet cannot load the page; most likely router client isolation; maintainer: not fixable in the app. USB `adb reverse` works around it [27].
- Deskreen: repeated "No WiFi and LAN connection" issues, `deskreen.local` fails to resolve, firewall exception not helping, local sharing mode failing (issues #176, #293, #298, #308, #309, #146) [47].
- Samsung: community workarounds involve disabling Windows Firewall [48]. Miracast: fails at "Connecting…"; one lead is 5 GHz DFS channels [21].
- Browser requirement: `VideoDecoder` (WebCodecs) and Screen Wake Lock exist **only in secure contexts (HTTPS)** [49][50]. A LAN-served receiver must solve certificates; Weylus documents a Firefox self-signed websocket bug [25].

### F7. Wrong resolution, scaling, orientation, blur
- Duet: only one scaling option on iPad Pro (2026-01-20); black bars, not full screen (2025-07-11); won't stay landscape (2026-08-01); no fullscreen on the foldable "iPhone Duo" (2026-11/12) [3].
- spacedesk: iOS/Android custom resolutions are capped at native because higher ones caused black screens [10].
- Luna: letterboxed 4:3 window on iPad external display (2025-02) [51]. OpenDisplay: foldable black bars, 5K exceeding H.264 limits [52].
- Deskreen: quality setting changes aspect ratio (#236) [47].

### F8. Sleep, wake, reconnect
- Sidecar: freezes while the Mac still shows it connected; "device timed out" needing iPad restart (macOS 26) [53][54].
- OpenDisplay: CPU climbs after sleep/wake restore; iPad behaviour when Mac sleeps (#75, #155) [52].
- Sunshine on Hyprland: virtual output frozen/black after resume [55]. Deskreen: stuck "waiting for source" after reconnect (#305) [47].

### F9. Updates break it
- Samsung: tablet no longer discovered or feature unusable after One UI updates [56][57].
- Duet: forced Windows upgrade left only mirroring (2026-06-22) [3]. XDisplay: crashes on Windows 11 24H2 (2025-01) [5].
- Miracast on build 26200: connection failures reported; regression not confirmed [21].

### F10. Touch and pen gaps
- No pressure in Blender; no stylus over USB; iPad on-screen keyboard stopped appearing for Windows text fields [3].
- Luna: no Pencil right-click, no on-screen keyboard (2025-02-27) [51].
- EasyCanvas: apps needing "Windows Ink off"/mouse mode do not work (2026-01-17) [5].
- Weylus: Windows stylus/touch long-standing request (#17, 36 comments) [28].

### F11. Heat, battery, host load
- spacedesk iOS: iPad Pro M4 "almost too hot to touch"; that user moved to Sunshine/Moonlight (2025-01); another heat report (2025-07) [4].
- Deskreen: high CPU (#31) [23].

### F12. Support dead-ends and nagging
- FAQ loops with no contact (Luna 2026-07-24, Duet 2026-01-08); constant rating prompts (Luna, Duet) [3][51].

**Sidecar specifically** also excludes anyone not all-Apple on one account; **Miracast/Samsung** depend on vendor radio and driver stacks the app cannot fix.

## 3. Feature list for us

### Table stakes (ship in v1 or we are "another one that never worked")
| Feature | Reason |
|---|---|
| True extend on Windows via a signed, bundled virtual display driver, clean install/uninstall | The main thing Deskreen/Weylus lack [24]; dummy plugs "defeat the purpose". |
| Mirror mode | Every product has it; also the fallback when the virtual display fails. |
| No account, no cloud, works offline | F3. |
| Diagnostics screen: host firewall, port reachability, client isolation hint, GPU/driver, codec, actual link state | F1, F5, F6 are mostly invisible to users today. |
| QR-code / URL pairing with manual IP fallback; do not depend on mDNS | Name resolution fails [47]. |
| Auto-reconnect and survive sleep/wake/lid close, keeping window layout (stable display identity) | F8; Apollo's fixed identity lets Windows remember layout [30]. |
| Resolution, aspect and scale taken from the receiver (devicePixelRatio), HiDPI, rotation and resize live | F7. |
| Sharp-text mode (native pixel mapping, high-quality static frames) and fps/bitrate choice | Productivity use is text; avoid silent 30 fps defaults [4]. |
| Hardware encode with automatic software fallback; choose capture/encode GPU on hybrid laptops | F5 iGPU/dGPU black screens. |
| Encryption on by default with pairing approval | Several OSS tools default to none [25][29][33]. |
| Touch, mouse, scroll, right-click, on-screen keyboard | F10. |
| Wake lock, fullscreen/PWA guidance, latency/fps overlay | Browser-receiver basics; wake lock needs HTTPS [50]. |

### Differentiators
| Feature | Reason |
|---|---|
| Browser receiver with **real input** (not view-only) on any device | Only spacedesk (beta, one viewer, limited input) and Weylus come close [10][11][25]. |
| Smooth HTTPS on LAN (local CA or pinned-cert flow, plain-HTTP degraded fallback) | Unlocks WebCodecs/wake lock; nobody makes this easy (our inference). Fallback feasibility ? — prototype WebRTC on HTTP. |
| Wired path: Android `adb reverse` or USB tethering, iPad USB networking | Users find USB more reliable [27][57b]; iPad browser-over-USB path is unverified — spike it. |
| Pen pressure/tilt via Pointer Events → Windows Ink, with a "mouse mode" toggle | Pressure is paywalled, Linux-only or missing [25][33]; app compatibility complaints [5]. Browser pressure support per device needs testing. |
| Linux host with working Wayland virtual output | Weakest area across the field [24][26]; raises scope — after Windows. |
| Multiple receivers, each its own display | Twomon limits to one [31]; spacedesk limits HTML5 to one [10]. |
| Old-device support in the receiver | Duet users complain old iPads were dropped [3]; browser baseline must be tested. |
| Free, open source, no expiring builds | F2; spacedesk non-commercial builds expire [9]. |

### Skip (for now)
| Feature | Reason |
|---|---|
| WAN remote desktop / relay | Sunshine, Duet Pro cover it; large security surface. |
| Native receiver apps | OpenDisplay already does this [33]; our edge is zero install. |
| macOS host | Needs private `CGVirtualDisplay` API that may break [33]; Sidecar covers Apple-only users. |
| Own kernel/display driver from scratch | Reuse an existing IDD driver (Virtual-Display-Driver or SudoVDA; check licence and signing) [30][45]. |
| Audio | Not a monitor need; add later. spacedesk and Sunshine have it. |
| Game-grade 4K120/HDR | Apollo/Sunshine serve it; HDR causes washouts and black screens [30][42b][43]. |
| Video wall, keyboard/mouse sharing, phone casting, webcam | Scope creep seen in Duet/Any Display. |
| Hardware dongle | Luna's niche [6]. |

## 4. Open questions to spike
1. Which signed Windows virtual display driver can we redistribute (licence, ARM64 signing [45])?
2. Receiver transport: WebRTC vs WebCodecs+WebSocket: latency and text sharpness on iPad Safari and old Android.
3. HTTPS-on-LAN onboarding that a non-technical user finishes.
4. Which wired paths work from a plain browser on iPadOS.

## 5. Sources
1. Duet products API: https://account.duetdisplay.com/api/products
2. https://www.duetdisplay.com/
3. Duet App Store reviews: https://apps.apple.com/us/app/id935754064?see-all=reviews ; feed https://itunes.apple.com/us/rss/customerreviews/page=1/id=935754064/sortby=mostrecent/json (change page=, /gb/)
4. spacedesk iOS reviews: https://apps.apple.com/us/app/id1069217220?see-all=reviews
5. XDisplay reviews: https://apps.apple.com/us/app/id1029826922?see-all=reviews , https://apps.apple.com/us/app/id1029826353?see-all=reviews ; EasyCanvas: https://apps.apple.com/us/app/id1228034134?see-all=reviews
6. https://astropad.com/product/lunadisplay/
7. https://apps.apple.com/us/app/id6758788573
8. https://www.spacedesk.net/download/
9. https://spacedesk.net/licensing/
10. https://manual.spacedesk.net/Limitations.html
11. https://manual.spacedesk.net/MouseKeyboardTouchscreenAndPenIn.html , https://manual.spacedesk.net/PasswordProtectionandEncryption.html
12. https://manual.spacedesk.net/Frameratepersecond.html
13. https://www.splashtop.com/wiredxdisplay
14. https://superdisplay.app/
15. https://play.google.com/store/apps/details?id=com.kelocube.mirrorclient
16. https://support.apple.com/en-us/102597
17. https://support.apple.com/en-us/102459
18. https://www.samsung.com/us/support/answer/ANS10002024/
19. https://sammobile.com/news/samsung-galaxy-tablet-second-screen-explained/ (seen via search summary only)
20. https://support.microsoft.com/help/4012820/
21. https://learn.microsoft.com/en-us/answers/questions/5955935/miracast-connectivity-issue-on-windows-11-build-26
22. https://deskreen.com/
23. https://github.com/pavlobu/deskreen
24. https://github.com/pavlobu/deskreen/issues/42
25. https://github.com/H-M-H/Weylus
26. https://github.com/H-M-H/Weylus/issues/3
27. https://github.com/H-M-H/Weylus/issues/283
28. https://github.com/H-M-H/Weylus/issues/17
29. https://docs.lizardbyte.dev/projects/sunshine/latest/md_docs_2configuration.html
30. https://github.com/ClassicOldSong/Apollo
31. https://apps.apple.com/us/app/twomon-se/id1420380805
32. https://apps.apple.com/us/app/easycanvas2025/id6480147068 and [5]
33. https://opendisplay.app/ , https://github.com/peetzweg/opendisplay
34. https://anydisplay.app/en , https://play.google.com/store/apps/details?id=net.fullstackhub.anydisplay
35. https://github.com/pocasolta01/apollo-pocasolta (unofficial fork; seen via search summary)
36. https://play.google.com/store/apps/details?id=com.kairos.duet
37. https://github.com/peetzweg/opendisplay/issues/160
38. https://www.trustpilot.com/review/duetdisplay.com
39. https://r2.community.samsung.com/t5/Tablets/Tab-s8-plus-lag-spikes-when-using-second-screen/m-p/11744217 (seen via search summary)
40. https://www.spacedesk.net/support-forum/topic/black-screen-after-updating-spacedesk-drivers/ (forum items seen via search summary)
41. https://www.spacedesk.net/support-forum/topic/spacedesk-2-2-25-and-android-2-1-37-h264-encoding-show-black-screen/
42. https://github.com/ClassicOldSong/Apollo/issues/1532 ; 42b. https://github.com/ClassicOldSong/Apollo/issues/1147
43. https://help.astropad.com/article/325-black-screen-luna-windows
44. https://support.astropad.com/en/articles/16546931-how-to-resolve-the-luna-is-setting-up-issue-on-windows
45. https://github.com/VirtualDrivers/Virtual-Display-Driver/issues (#241, #285, #10, #189, #31, #277, #465)
46. https://www.duetdisplay.com/help-center/duet-exe-is-missing-after-a-few-sessions (seen via search summary)
47. https://github.com/pavlobu/deskreen/issues
48. https://r1.community.samsung.com/t5/tablets/second-screen-not-working/td-p/34229527 (seen via search summary)
49. https://developer.mozilla.org/en-US/docs/Web/API/VideoDecoder
50. https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API
51. Luna reviews: https://apps.apple.com/us/app/id1250259715?see-all=reviews
52. https://github.com/peetzweg/opendisplay/issues (#75, #155, #271, #448)
53. https://discussions.apple.com/thread/253512203
54. https://discussions.apple.com/thread/256145206
55. https://github.com/jhonsnake/sunshine-hyprland-virtual-display
56. https://eu.community.samsung.com/t5/tablets/one-ui7-update-and-second-screen/m-p/12042378 (seen via search summary)
57. https://eu.community.samsung.com/t5/other-galaxy-s-series/second-screen-issues-for-months-if-not-years/td-p/10100395 ; 57b. USB-vs-wireless anecdotes: https://forums.macrumors.com/threads/everything-you-wanted-to-know-about-using-sidecar-on-ipad.2343918/ (seen via search summary)
