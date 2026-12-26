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
- If the direct path fails: a fresh peer connection, and if that shows no picture within 2 seconds (desktop app only) sealed video through the LAN relay over TCP. The direct path takes over as soon as it works, and is tried again every 30 seconds. This also covers firewalls that block UDP and Android over a USB cable (`adb reverse`).
- A connection counts as working once the device says a picture is on its screen, not when the network does. A stream it cannot show is replaced by a simpler one: another codec, then Full HD, then still images.
- The monitor is kept for a grace period after a device disappears, so windows do not jump when a tablet sleeps.
- Input is state, not events. On any disconnect the host releases every button and key the device held.
- Each negotiation has a generation number; late messages from an earlier one are ignored.

## Picture

- Chromium's bandwidth estimate starts low and is capped by the settings of whichever stream is applied last, which is the sound. `host/sdp.ts` therefore puts the same limits on both. Without that, scrolling text ran at 2 to 6 pictures a second, with it at 56 (1492 x 1042, software encoder).
- The sender asks the receiver for no playout delay through a Chromium field trial. Between two Chromium peers this takes the buffer from about 49 ms to 2 ms. The same request in the page itself is not supported by Safari, so this is what should help there. Not measured on an iPad.
- Asking the capture to repeat still frames (a minimum rate of 0) was tried and dropped: it cost a third of the frame rate while scrolling.

### Bad Wi-Fi

Measured with `tests/e2e/network.mjs`: a browser as the computer, 960 x 600, software encoder, busy test machine, a simulated link. Single runs differ by a few pictures a second.

| Network                                  | Before                                     | Now                            |
| ---------------------------------------- | ------------------------------------------ | ------------------------------ |
| Good                                     | 37 to 44 pictures a second, first in 0.6 s | the same                       |
| 1 or 3 % loss, 40 ms jitter, short holds | 36 to 47, no freeze above 0.2 s            | the same                       |
| 8 Mbit/s                                 | 24 to 31                                   | the same                       |
| Gone for 1 to 15 s                       | moves again within 0.6 s                   | the same                       |
| Gone for 20 s                            | moves again after 6.6 s                    | 0.3 to 0.6 s                   |
| Direct path blocked                      | first picture after 8.6 s                  | 2.5 s                          |
| Direct path blocked, 8 Mbit/s            | 3.5 a second, 0.6 s late                   | 15 to 16 a second, 0.14 s late |
| Direct path blocked, gone for 4 s        | moves again after 9.5 s                    | 1.5 to 1.7 s                   |
| Direct path breaks while it plays        | moves again after 15.4 s                   | 5.3 s                          |
| A new address                            | moves again after 1.5 to 1.6 s             | the same                       |
| Typing, direct path blocked, 8 Mbit/s    | each letter 0.7 s late                     | 0.06 s late                    |
| 8 % loss                                 | 2 to 4 a second                            | the same                       |
| 3 Mbit/s                                 | 1 a second                                 | the same                       |

- A quiet connection is kept, because it usually recovers by itself within half a second. After 3 to 4 seconds of silence the device says that it is reconnecting and gets the relay ready. Through the relay it takes about 5 seconds.
- If the relay answers while the direct connection is silent, only the direct path is blocked, for example by a VPN that was just switched on. The device tells the computer so, which gives the direct path 2 more seconds and then takes the relay.
- After a silence the computer sends a full picture at once. The device asks for one only about two seconds later, and the desktop app stood still that long after 4 seconds without a network. Now it is 0.5 to 0.7 seconds. Chromium 159 ignores `encodeOptions.keyFrame`, but switching the encoding off and on does it.
- Through the relay as images, the computer compares the dots of each picture with those it sent last. Small changes, such as typing or a blinking cursor, go as sharp pieces of the picture. Pictures only get coarser and smaller while most of the screen keeps moving and they arrive slowly, and sharp again 0.4 seconds later. Comparing costs far less than making an image to compare: 3 ms instead of 40 at 1492 x 1042. A screen that stands still used to keep the browser busy for 0.56 seconds of every second, now for 0.04.
- Not solved: above 5 % loss, and at 3 Mbit/s, Chromium's bandwidth estimate collapses. A higher minimum bitrate (2.5 and 4 Mbit/s) was tried and dropped. It gave 2 to 4 pictures a second, still not usable, and the first picture took up to 4 seconds.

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
- Bad Wi-Fi, in `tests/e2e/network.mjs`: the device's browser sits in a network namespace whose only way out is a program that loses, delays, holds and cuts packets. Needs root on Linux and skips itself elsewhere, so GitHub runs it in a step of its own.
- The same on GitHub's Windows and macOS runners as far as they allow.
