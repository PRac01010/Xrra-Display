# Xrra Display

Turn iPads, phones, tablets and spare computers into extra monitors. Scan a code with the device and it becomes a screen. Nothing to install on the device, no account, no subscription, and the picture never passes through anyone else's server.

- **Extend or copy.** Each device becomes a real monitor of its own, sized to its screen, or shows a copy of one you have.
- **Any number of screens.** Every device has its own size, quality and settings, up to what your computer can encode at once.
- **Touch, pen, mouse, trackpad and keyboard** work back to the computer, including an on-screen keyboard and special keys.
- **It comes back by itself** after sleep, Wi-Fi changes and restarts, and your windows stay where they were.
- **Works without internet.** Your own Wi-Fi, or a USB cable for Android, is enough.

There are two ways to use it.

|                              | Desktop app                                  | Web app                                    |
| ---------------------------- | -------------------------------------------- | ------------------------------------------ |
| On the computer              | Windows, macOS or Linux app                  | Any desktop browser, nothing to install    |
| Adds monitor space           | Yes                                          | No, it can only show what is already there |
| Touch, pen and keyboard back | Yes                                          | No                                         |
| Address for the device       | On your own network, shown as a code to scan | <https://xrra-display.vercel.app>          |

In both cases the computer and the device have to be on the same network. The web address only introduces them to each other.

A web page is not allowed to add monitors or press keys on a computer. That is the only reason the desktop app exists.

## State of this version

Read this first. Version 0.1 has been tested automatically, end to end, on Linux with the device page in Chromium, Firefox and WebKitGTK. **It has never run on a real Windows PC, Mac or iPad.**

| Part                                          | State                                                                                                                                                           |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux app (X11)                               | Tested for real: monitors, picture, touch, keyboard, reconnecting                                                                                               |
| Web app, relay and pairing                    | Tested for real, also against the deployed copy                                                                                                                 |
| Device page on iPad, iPhone, Android, Firefox | Tested in Chromium, Firefox and WebKitGTK on Linux. Never on a real iPad, iPhone or Android device                                                              |
| macOS app                                     | Written and tested against a stand-in for its helper, which itself was only checked for syntax. Uses an Apple interface that is not documented and could change |
| Windows app                                   | Written, its logic checked under Wine. The monitor driver compiles against Microsoft's headers but was never installed anywhere                                 |

## Install

There are no ready-made downloads yet, so build it on the computer you want to use. You need [Node.js](https://nodejs.org) 22 or newer.

```sh
npm install
npm run installer      # makes the installer for this system in apps/desktop/release
```

`npm start` runs it without installing.

**macOS 13 or newer.** Install Apple's command line tools first: `xcode-select --install`. The app is not signed by a registered developer, so an app copied from another Mac has to be approved under System Settings, Privacy & Security. On first use macOS asks for Screen & System Audio Recording and for Accessibility. After each new build, remove the old entry in both lists and add it again.

**Windows 10 (1903) or newer.** Adding monitors needs a driver. Either build ours first, as described in [`apps/desktop/native/windows`](apps/desktop/native/windows/README.md), or install [Parsec's free virtual display driver](https://builds.parsec.app/vdd/parsec-vdd-0.45.0.0.exe), which the app finds by itself. Without either, devices can still show a copy.

**Linux.** With X11, monitors need a free output on the graphics card, and input needs `libXtst`. On Wayland, Sway and Hyprland can add monitors. Other Wayland desktops can only copy, and input from devices does not work on any of them.

## Use

1. Start the app on the computer and connect the device to the same Wi-Fi.
2. Point the device's camera at the code and open the link.
3. Drag windows onto the new monitor. **Move it on the desktop** in the app opens the system's display settings, where you choose which side it is on.

On the device, the small handle at the edge opens its controls: keyboard, special keys, full screen, size, quality, sound and touch behaviour. On an iPad, add the page to the Home Screen from that panel to use the whole screen.

**No camera?** Type the address shown in the app. Both screens then show six digits, and you press Allow on the computer if they match.

**Android on a cable.** Install Google's platform tools (`adb`), turn on USB debugging on the device, and choose **Android on USB** in the app.

## When something is wrong

| What you see                            | What to do                                                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The page does not open on the device    | Both must be on the same network. Guest Wi-Fi usually keeps devices apart. On Windows, allow the app through the firewall                               |
| It connects but scrolling is not smooth | Move closer to the router, or choose Balanced. Tap the device's name in the app: it says whether the graphics chip or the processor encodes the picture |
| The picture is dark on a Mac            | Turn on Screen & System Audio Recording and restart the app                                                                                             |
| The screen goes to sleep                | Browsers cannot always prevent that on a plain Wi-Fi connection. Set Auto-Lock to Never while you use it                                                |
| Anything else                           | Settings, **Copy report**. It contains no passwords or pictures                                                                                         |

A 2388 × 1668 screen is a lot of pixels. Most computers have a graphics chip that encodes video, which should handle it, though that is not measured yet. On a processor alone, four shared server cores managed about 20 pictures a second at that size, and 56 at 1492 × 1042.

## Limits

- Protected video from streaming services stays black, as in every program of this kind.
- Pressure and tilt of a pen arrive only where the system accepts them from an app.
- "Light" quality saves data by dropping pictures: fast scrolling is not smooth with it.
- The page on your own network is not encrypted, although everything it sends afterwards is. See [SECURITY.md](SECURITY.md).

## Run your own web app

The web app is one small server without a database. `npm run serve` runs it locally, and [`server/README.md`](server/README.md) covers Docker and Vercel. On Vercel, set `REDIS_URL` if several people use it at the same time. Without it, one person's devices find their computer, but in a rush some do not.

## Develop

```sh
npm run check                                   # types, style and unit tests
npm run build && npm run test:e2e               # the real thing, on Linux with Xorg's dummy driver
E2E_FIREFOX=/path/to/firefox npm run test:e2e   # also in Firefox, and in WebKitGTK if webkit2gtk-driver and xvfb are installed
E2E_URL=https://… node tests/e2e/web.mjs        # the same against a deployed copy
```

[docs/DESIGN.md](docs/DESIGN.md) explains how it is built and why, and [docs/research](docs/research) holds the survey of Duet Display, Luna Display, spacedesk, Splashtop, Sidecar and the others that it is based on.

MIT licence. Copyright 2026 Philip Racusin.
