# Xrra Display: design

## What this is for

One person needs phones, iPads and spare computers to act as real extra monitors for their own work, and every commercial product they tried was unreliable. The work includes confidential material, so nothing on screen may pass through anyone else's servers. The result is open source (MIT) and scales to any number of screens.

Success means: scan a code, and the device is a monitor within seconds; it comes back by itself after sleep, Wi-Fi changes and restarts; text is sharp; and when something cannot work, the app says why in plain words.

**Goals.** Extend and mirror. Any device with a browser, nothing to install on it. Touch, pen, keyboard, mouse and trackpad sent back. Many devices at once, each with its own size and settings. Windows, macOS and Linux computers. Works with no internet, no account, no subscription, no telemetry.

**Not goals for v1.** Remote desktop over the internet, native mobile apps, HDR, gaming latency, protected (DRM) video.

**Anti-goals.** Silent failure. A spinner without a reason. Asking the user to trust a third party's certificate or cloud.

## What the research says users hate

From `research/01-landscape.md`, in order: it does not connect or it drops; surprise subscriptions and forced accounts; lag; black screens; wrong resolution or blurry text; drivers that break the PC. Reliability is therefore the feature. Every connection has a fallback, every failure has a reason, and every session heals itself.

## Approaches considered

1. **Native host in Rust or C++ plus native mobile apps.** Lowest possible latency. Needs an app-store presence, three capture/encode stacks and a mobile app per platform. Too much surface for one owner to keep reliable.
2. **Pure web app.** Zero install, deployable today. A web page cannot create a monitor or inject input, so it can only mirror. Good as a companion mode, not as the product.
3. **One web codebase plus a thin native layer (chosen).** The device side is a web page. The computer side is the same web code inside Electron, whose Chromium already contains tuned capture, hardware encoding and WebRTC for all three systems. Native code only does what the web cannot: create monitors and inject input. A spike measured 2388x1668 at ~55 fps and 79 ms median screen-to-screen with software encoding on 4 shared cores.

## Shape

```
 computer                                                     phone / tablet / laptop
 +---------------------------------------------+              +------------------------+
 | Electron main                               |   page over  | any browser            |
 |  LAN server: page + relay  <----------------+--- http -----+--> device page         |
 |  DisplayManager -> DisplayBackend per OS    |              |                        |
 |  InputRouter    -> Injector per OS          |   sealed     |                        |
 |        ^ IPC                                |  signaling   |                        |
 |        v                                    |              |                        |
 | Host window (web code)                      |              |                        |
 |  HostEngine -> DeviceSession per device ----+== WebRTC =====+==> video, input       |
 +---------------------------------------------+   direct     +------------------------+
                        \____ optional public relay (sealed envelopes only) ____/
```

| Package         | Contents                                                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core` | Pairing crypto, relay hub and client, message schemas, gestures, keymap, display sizing. Pure TypeScript, no DOM.                |
| `apps/web`      | `/` device page, `/host` host page. The host page runs in a plain browser (mirror only) and inside the desktop app (everything). |
| `apps/desktop`  | Electron shell, LAN server, display backends, injectors, native helper sources.                                                  |
| `server`        | The same relay and page as a standalone Node server, a Docker image and a Vercel deployment.                                     |

## Pairing and trust

- **QR code.** Carries a one-time 256-bit secret after `#`, which browsers never send to servers. Used up by the first device that pairs.
- **Typed address or code.** Both screens show the same six digits; the person at the computer presses Allow. Accepted only while the "Add a screen" panel is open.
- **Known devices** reconnect with a per-device secret issued at pairing. Removing a device deletes it.

Everything after the handshake is sealed end to end, including WebRTC's certificate fingerprints, so a relay can only drop messages. Video and input travel over DTLS-SRTP directly between the two machines. Details and limits: `SECURITY.md`.

**Known limit.** The LAN page is plain http, because browsers will not accept a private certificate without frightening warnings. Someone actively tampering with your own network could alter that page. Passive listeners learn nothing. On networks you do not control, use the https deployment.

## Sessions

`DeviceSession` is keyed by device id and outlives any one connection.

- The relay socket is only needed to connect. If it drops while video is flowing, nothing visible happens; control messages move to a data channel.
- If the direct path fails: a fresh peer connection, then (desktop app only) sealed video through the LAN relay over TCP, while the direct path is tried again every 30 seconds. This also covers firewalls that block UDP and Android over a USB cable (`adb reverse`).
- A connection counts as working once the device says a picture is on its screen, not when the network does. A stream it cannot show is replaced by a simpler one: another codec, then Full HD, then still images.
- The monitor is kept for a grace period after a device disappears, so windows do not jump when a tablet sleeps.
- Input is state, not events. On any disconnect the host releases every button and key the device held.
- Each negotiation has a generation number; late messages from an earlier one are ignored. An answer goes back the way its offer came, because after a crash the old direct connection looks fine for seconds and swallows messages.
- Waiting times are measured with a clock that nobody can set. After sleep, the relay first reads what arrived before it decides who is gone.
- An open page that no longer reaches the address it came from also tries the computer's `.local` name, which survives a change from cable to Wi-Fi. An attempt that does not open within two seconds is given up, since some networks never answer for such names. The app lets in pages from the last ten addresses it had (`settings.json`), also after a restart.
- On Linux with X11 the app remembers where each device's monitor was. Whichever device returns first, everyone gets the old place back. If nothing is next to that place any more, for example without the external display, the monitor goes to the right edge until its neighbour returns, because the pointer gets lost in empty space. Sway and Hyprland place new monitors themselves, and the app does not remember those.

## Picture

- Chromium's bandwidth estimate starts low and is capped by the settings of whichever stream is applied last, which is the sound. `host/sdp.ts` therefore puts the same limits on both. Without that, scrolling text ran at 2 to 6 pictures a second, with it at 56 (1492 x 1042, software encoder).
- The sender asks the receiver for no playout delay through a Chromium field trial. Between two Chromium peers this takes the buffer from about 49 ms to 2 ms. The same request in the page itself is not supported by Safari, so this is what should help there. Not measured on an iPad.
- Several devices share one limit on frames per second (`host/pace.ts`), such that software encoders use at most half of the processor. The other half is for the person's own programs, so several screens with moving pictures can be slower than the computer could manage. The resolution never drops for lack of processor time, so text stays sharp. Below 20 a second the person is told.
- Chromium's own protection is off, because it looks at one device at a time and gives speed back late. For half a minute after the text on three of four devices stopped moving, the fourth had 7 to 13 pictures a second, where it had 40 to 47 alone. With the shared limit it had 9 to 21 (`load.mjs calm`, three runs each at a load average of about 10 on 4 cores; with more going on both are slower). It does not get everything back, because on X11 Chromium goes on encoding monitors on which nothing moves, at 15 to 35 pictures a second.
- The desktop app counts the processor time of the window that encodes. Waiting for other programs is not work, so it does not lower the limit. A browser as the host only knows how long encoding took, and slows down more than necessary while other programs are busy.
- A display is captured once for everybody who copies it, with all of its pixels. Chromium gives a second capture of the same display the size of the first.
- Asking the capture to repeat still frames (a minimum rate of 0) was tried and dropped: it cost a third of the frame rate while scrolling.

## The hosted copy

Vercel may run several instances of the relay that share nothing without Redis. In a burst of 32 connections, only 5 of 16 pairs met; one pair at a time, 12 of 12 did. A device that does not find its computer therefore reconnects after 4 seconds, then less and less often, and after a few minutes it no longer keeps a connection open between looks. That helps only partly: in the same burst 9 of 16 pairs met within a minute. `REDIS_URL` is the real answer for more than one person.

## Contracts between modules

- `apps/desktop/src/displays/types.ts`: `DisplayBackend`, implemented per OS.
- `apps/desktop/src/input/types.ts`: `Injector`, implemented per OS. All ordering, diffing and safety lives in the shared `InputRouter`.
- `apps/web/src/host/platform.ts`: `HostPlatform`, implemented by the browser and by the Electron bridge.

### Virtual monitors

| OS                              | Primary                                                                                                                                                  | Fallback                |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Windows                         | Our own IddCx driver (`apps/desktop/native/windows`), built in CI, signed on the user's PC with a certificate whose private key is destroyed right after | Parsec VDD if installed |
| macOS                           | `CGVirtualDisplay` through a small helper process                                                                                                        | Mirror                  |
| Linux X11                       | Any spare RandR output                                                                                                                                   | Mirror                  |
| Linux wlroots / Hyprland / Sway | Headless outputs                                                                                                                                         | Mirror                  |

We do not ship SudoVDA although it is good: installing it puts its author's certificate in the machine's trusted root store.

## Testing

- Unit tests for everything pure.
- End to end, for real: an X server with hot-pluggable outputs, the packaged host, a Chromium device page. Asserts that a monitor appears at the device's size, that a clock painted on it is read back from the decoded video (which gives true latency), and that a touch moves the real pointer to the right pixel.
- `tests/e2e/load.mjs`, by hand because it takes minutes: up to six devices with moving text, 40 connections and 40 rotations while counting what is left behind, the app or a device frozen for up to 90 seconds as in sleep, crashes of each process, and a computer that gets another address.
- The same on GitHub's Windows and macOS runners as far as they allow.
