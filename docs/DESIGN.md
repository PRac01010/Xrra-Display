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
- **Typed address or code.** Both screens show the same six digits; the person at the computer presses Allow. Accepted only while the "Add a screen" panel is open. Both sides limit the tries: five at once, then one every three seconds.
- **Known devices** reconnect with a per-device secret issued at pairing. Removing a device deletes it.

Everything after the handshake is sealed end to end, including WebRTC's certificate fingerprints, so a relay can only drop messages. Video and input travel over DTLS-SRTP directly between the two machines. Details and limits: `SECURITY.md`.

**Known limit.** The LAN page is plain http, because browsers will not accept a private certificate without frightening warnings. Someone actively tampering with your own network could alter that page. Passive listeners learn nothing. On networks you do not control, use the https deployment.

## When a device does not connect

The person sees a code, and nothing happens. The app knows more than that, so it says so.

- **Which address.** `shell/addresses.ts` sorts adapters by what a device on the same Wi-Fi can reach: Wi-Fi, cable, then the rest, VPNs last. Adapters inside the computer (Hyper-V, WSL, Docker, VirtualBox, VMware, Parallels) and mobile data are left out. Names mislead on Windows, where a VPN may be called "Ethernet 3", so descriptions and hardware addresses count too. An adapter through which a new device was let in goes first the next time on that network. Never while a code is on screen, which would otherwise change under the camera.
- **How far a device got.** The LAN server notes who asked for the page and whose page called back. The engine knows who connected, was turned away, was let in and got a picture. `host/help.ts` turns the newest of these into one line and, after a wait that depends on the stage, into at most three causes. Once a device has reached the page, the network and the firewall are no longer among them.
- **The firewall** (`shell/network.ts`) is read without administrator rights. On Windows that means the rules in the registry for this program and port on the kind of network an adapter is on, what the company sets, and whether another firewall has taken over; on macOS what its own tool prints. "Let devices in" runs the setup script with `-FirewallOnly`, which sets the rule and installs nothing. It is only offered where a rule for this app helps, not when Windows is set to refuse everything or the company decides. That the app can open its own page proves that it listens, not that the firewall is open, and the text claims no more.
- **When it looks.** When the window opens, when networks change (on Windows once more after ten seconds, because it calls a network public until it has recognised it), when someone comes back to the window, and on "Check again". Not on a timer.

## Sessions

`DeviceSession` is keyed by device id and outlives any one connection.

- The relay socket is only needed to connect. If it drops while video is flowing, nothing visible happens; control messages move to a data channel.
- If the direct path fails: a fresh peer connection, and if that shows no picture within 2 seconds (desktop app only) sealed video through the LAN relay over TCP. The direct path takes over as soon as it works, and is tried again every 30 seconds. This also covers firewalls that block UDP and Android over a USB cable (`adb reverse`).
- A connection counts as working once the device says a picture is on its screen, not when the network does. A stream it cannot show is replaced by a simpler one: another codec, then Full HD, then still images.
- A first picture can also just be late, on bad Wi-Fi or a busy computer. So after 10 seconds with a smaller picture, a second connection tries all pixels behind it, and takes over only when the device shows them. Otherwise nobody notices, and the next try comes after 40 seconds, then after 160 and so on. Before version 0.1.3 the smaller picture stayed for as long as the device was connected.
- The monitor is kept for a grace period after a device disappears, so windows do not jump when a tablet sleeps.
- Input is state, not events. On any disconnect the host releases every button and key the device held.
- How often a held key repeats is up to the device on Windows and macOS. Until the release of a key arrives, the computer cannot know that it is only late, so a timer there would type on by itself. Before version 0.1.3 that happened on a busy Mac, where one space became three. On Linux the X server repeats held keys, so a late release still has that effect there.
- Each negotiation has a generation number; late messages from an earlier one are ignored. An answer goes back the way its offer came, because after a crash the old direct connection looks fine for seconds and swallows messages.
- Waiting times are measured with a clock that nobody can set. After sleep, the relay first reads what arrived before it decides who is gone.
- An open page that no longer reaches the address it came from also tries the computer's `.local` name, which survives a change from cable to Wi-Fi. An attempt that does not open within two seconds is given up, since some networks never answer for such names. The app lets in pages from the last ten addresses it had (`settings.json`), also after a restart.
- At both places the page accepts only the computer it belongs to, which it knows by its room. Another one gets no handshake: the page shows that it answers, tries both places again at most five seconds apart, and pairs with it only after a tap. Until that one has let it in, the computers it is already paired with are accepted too, because they prove themselves with their secret. Anyone can claim a room, so a page on the local network that is not let in within 20 seconds tries the other place. A refusal is not sealed, so the page asks about it again every minute.
- On Linux with X11, and on Windows with Parsec's driver, the app remembers where each device's monitor was. Whichever device returns first, everyone gets the old place back. If another monitor leaves and the system closes the gap, the app does not take that for a choice of the person.
- On X11, if nothing is next to that place when the device connects, for example without the external display, the monitor goes to the right edge until its neighbour returns. A monitor that stands in its own place stays there when the one before it leaves or turns, because windows do not move along with their monitor: of three window managers tried, two left them on the main display. The pointer crosses the empty space, out of sight for a moment. For the same reason, windows stay behind when a monitor goes from the edge to its old place. Sway and Hyprland place new monitors themselves, and the app does not remember those.

## Picture

- Chromium's bandwidth estimate starts low and is capped by the settings of whichever stream is applied last, which is the sound. `host/sdp.ts` therefore puts the same limits on both. Without that, scrolling text ran at 2 to 6 pictures a second, with it at 56 (1492 x 1042, software encoder).
- The sender asks the receiver for no playout delay through a Chromium field trial. Between two Chromium peers this takes the buffer from about 49 ms to 2 ms. The same request in the page itself is not supported by Safari, so this is what should help there. Not measured on an iPad.
- Several devices share one limit on frames per second (`host/pace.ts`), such that software encoders use at most half of the processor. The other half is for the person's own programs, so several screens with moving pictures can be slower than the computer could manage. Below 20 a second the person is told.
- Text that stands still always has all of its pixels. Only while so much moves that the processor would encode fewer than five pictures a second do they get half the width and height (`Relief` in `host/pace.ts`). That is a vicious circle otherwise: the text moves further between two pictures, and each takes longer. On GitHub's Macs and Windows PCs without a hardware encoder, scrolling at the full resolution of an iPad ran at 1.3 to 2.7 pictures a second, while small changes ran at 20 to 38. How long a picture takes is only known once it is finished, so where one takes seconds, the help comes seconds later.
- Chromium's own protection is off, because it looks at one device at a time and gives speed back late. For half a minute after the text on three of four devices stopped moving, the fourth had 7 to 13 pictures a second, where it had 40 to 47 alone. With the shared limit it had 9 to 21 (`load.mjs calm`, three runs each at a load average of about 10 on 4 cores; with more going on both are slower). It does not get everything back, because on X11 Chromium goes on encoding monitors on which nothing moves, at 15 to 35 pictures a second.
- The desktop app counts the processor time of the window that encodes. Waiting for other programs is not work, so it does not lower the limit. A browser as the host only knows how long encoding took, and slows down more than necessary while other programs are busy.
- A display is captured once for everybody who copies it, with all of its pixels. Chromium gives a second capture of the same display the size of the first. So a new capture starts only once every device has let go of the old one, including those that get their picture through the app.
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

- A quiet connection is kept, because it usually recovers by itself within half a second. After 3 to 4 seconds of silence the device says that it is reconnecting and gets the relay ready. Through the relay it takes about 5 seconds. Meanwhile settings and turns go through the relay and over the quiet connection as well, so that the last one counts if it recovers. Input stays on the quiet connection, because a key press that arrives after its release would be held.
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
| Windows                         | Our own IddCx driver (`apps/desktop/native/windows`), built in CI, signed on the user's PC with a certificate whose private key is destroyed right after | Parsec VDD, when wanted |
| macOS                           | `CGVirtualDisplay` through a small helper process                                                                                                        | Mirror                  |
| Linux X11                       | Any spare RandR output                                                                                                                                   | Mirror                  |
| Linux wlroots / Hyprland / Sway | Headless outputs                                                                                                                                         | Mirror                  |

What GitHub's Macs showed about `CGVirtualDisplay` (macOS 15 and 26, `macos-probe.ts`):

- A monitor can change its size in place. On Apple silicon that takes under 0.3 seconds. On Intel the process that owns the monitor keeps seeing the old size for good, although every other process sees the new one, so the helper starts itself once more to ask.
- On Apple silicon macOS lists sharp modes of 480 x 1038 and 512 x 1108 points and never switches to them. From 528 x 1144 on it works. `modeFor` stays above that.
- When the helper is killed while it holds a button and a key, the next one lets go of both about 0.3 seconds later.

We do not ship SudoVDA although it is good: installing it puts its author's certificate in the machine's trusted root store.

Parsec's driver is never shipped either, because we know of no permission to pass it on. The app offers it only when it came without a driver of its own (`createWindowsBackends`): on a click it downloads Parsec's installer from Parsec, compares the SHA-256, and compares it again in the process that starts it elevated, through a handle that keeps others from writing to the file (`windows-parsec-setup.ts`). It knows two versions. Some copies of Windows refuse to start 0.45, ours for testing among them, and there 0.41 worked. So the app installs 0.45, asks it for its version, and installs 0.41 over it if no answer comes within 30 seconds.

Parsec's driver removes its monitors about a second after the last keepalive. While monitors change, Windows can hold up a call, and with it the app's main thread, for longer than that. The keepalive therefore has a thread of its own (`windows-pulse.ts`), which does nothing else and shares nothing with the app.

All monitors of Parsec's driver describe themselves alike, so Windows and Electron tell them apart only by their number, and the driver gives a new one the lowest free number. The app therefore puts them back in their places when one joins or leaves. After sleep it first brings back the monitors of other devices whose number would otherwise go to somebody else.

## Setup without hosted builds

`setup/windows.ps1` and `setup/mac.sh` turn the unpacked ZIP into an installed app on the user's own computer. They contain only what differs between the systems. `setup/make.mjs` does the rest, in a private folder with a copy of the source. PowerShell 5.1 and bash 3.2 are what those systems come with, so nothing newer may be used. `npx vitest run setup` tests both with stand-ins for the system's commands. Set `PWSH` to a PowerShell 7 if it is not in `/usr/bin`, and `XRRA_BASH` to a bash 3.2 to test with the one of the Mac.

## Testing

- Unit tests for everything pure.
- End to end, for real: an X server with hot-pluggable outputs, the desktop app run from its source folder (set `E2E_APP` to the path of a packed one to test that instead), a Chromium device page. Asserts that a monitor appears at the device's size, that a clock painted on it is read back from the decoded video (which gives true latency), and that a touch moves the real pointer to the right pixel.
- Bad Wi-Fi, in `tests/e2e/network.mjs`: the device's browser sits in a network namespace whose only way out is a program that loses, delays, holds and cuts packets. Needs root on Linux and skips itself elsewhere, so GitHub runs it in a step of its own.
- `tests/e2e/load.mjs`, by hand because it takes minutes: up to six devices with moving text, 40 connections and 40 rotations while counting what is left behind, the app or a device frozen for up to 90 seconds as in sleep, crashes of each process, and a computer that gets another address.
- The same on GitHub's Windows and macOS runners as far as they allow.
- The same device page in real Firefox and WebKitGTK, the closest engine to Safari on an iPad that runs on Linux (`tests/e2e/browsers.mjs`). This covers the direct and the relayed path, touch, typing, turning and layout at iPad and iPhone sizes. WebKitGTK is not Safari: it has no WebRTC, no on-screen keyboard and no Home Screen mode, so those still need a real iPad. The checks on GitHub skip both browsers, so this runs only on a computer that has them.
