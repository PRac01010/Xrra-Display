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

Read this first. It has been tested automatically, end to end, on Linux with the device page in Chromium, Firefox and WebKitGTK, and on GitHub's machines with macOS 15 and 26, on Apple silicon and Intel, and with Windows Server 2022 and 2025. A browser played the device there. Those machines are virtual and have no graphics chip that encodes video. **It has never run on a physical Windows PC, on a Mac that somebody uses, or with an iPad.**

| Part                                          | State                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux app (X11)                               | Tested for real: monitors, picture, touch, keyboard, reconnecting                                                                                                                                                                                                                                                         |
| Web app, relay and pairing                    | Tested for real, also against the deployed copy                                                                                                                                                                                                                                                                           |
| Device page on iPad, iPhone, Android, Firefox | Tested in Chromium, Firefox and WebKitGTK on Linux. Never on a real iPad, iPhone or Android device                                                                                                                                                                                                                        |
| macOS app                                     | Set up, monitors, picture, touch, keyboard, turning and reconnecting were tried on GitHub's Macs with macOS 15 and 26, both Apple silicon and Intel. Uses an Apple interface that is not documented and could change                                                                                                      |
| Windows app                                   | With Parsec's driver, monitors, picture, touch, keyboard, turning and a crash of the driver were tried on GitHub's Windows Server 2022 and 2025. With our own driver it was only tried in an emulated PC, where Windows [crashed three times](apps/desktop/native/windows/README.md#the-crash). Never on Windows 10 or 11 |
| Setup scripts for Windows and the Mac         | Each made and installed the app on GitHub's machines from a downloaded copy, without the Node.js that those machines come with                                                                                                                                                                                            |
| Getting Parsec's monitor driver               | One click in the app downloaded, checked and installed it on Windows Server 2022 and 2025. The change to the older version was tried in the emulated PC                                                                                                                                                                   |

## Install

There are no ready-made downloads yet. Instead, a script makes the app on your own computer and installs it. You need no knowledge of programming, about 3 GB of free space and 5 to 15 minutes. It downloads about 350 MB.

First press the green **Code** button at the top of this page on GitHub and choose **Download ZIP**.

### Windows 10 (1903) or newer

**Windows 11: look at one setting first.** Open **Windows Security**, then **App & browser control**, then **Smart App Control settings**. If it is **On**, Windows does not start "Set up on Windows" and shows a message of its own that offers no way to go on. It would block the finished app too, so it has to be off. Windows then no longer blocks every program that Microsoft does not know, and it may not let you turn this on again later. If you would rather keep it on, use the [web app](https://xrra-display.vercel.app), which can show a copy of a screen.

**Adding monitors** this way needs Windows 10 version 21H2 or newer and an Intel or AMD processor. On other PCs, devices can only show a copy of a screen, unless you first build [our own monitor driver](apps/desktop/native/windows/README.md).

1. Right-click the ZIP in your Downloads, choose **Extract All**, and open the new folder and the one inside it.
2. Double-click **Set up on Windows**. If Windows shows "Windows protected your PC", click **More info**, then **Run anyway**. It says that about every script from the internet that it does not know.
3. Leave the black window open. At the end Windows asks whether the installer may make changes. Choose **Yes**. The publisher is unknown because the installer was made just now, on your PC.
4. The app opens and offers to **set up** a monitor driver, which Windows needs to add monitors. This one comes from another company, Parsec. It is free, and the app downloads it from them when you click, not before. Without it, devices can still show a copy of a screen.

### macOS 13 or newer

1. Open the ZIP in your Downloads, if Safari has not done that already.
2. Open **Terminal** (press Command and Space, type Terminal), paste this line and press Return:

   ```sh
   bash ~/Downloads/Xrra-Display-main/setup/mac.sh
   ```

   If the folder is somewhere else, type `bash` and a space, drag the file `mac.sh` from the folder `setup` into the window and press Return. Double-clicking the file does not work, because macOS blocks scripts that were downloaded.

3. If macOS asks whether Terminal may open your Downloads, allow it. If Apple's command line tools are missing, macOS offers them. Click **Install**, and the script goes on when they are ready.
4. The app opens. macOS asks whether Xrra Display may find devices on local networks, and later the same about its helper. Click **Allow** both times, so that the picture takes the fastest way.
5. The app shows where to turn on Screen & System Audio Recording, so that devices can show the screen, and Accessibility, so that touch and keyboard work.

### Afterwards

- **Update:** delete the old ZIP and its folder first, so that the new ones get the same names. Then do the same again. Your devices stay paired. On a Mac, allow the two permissions again, because macOS ties them to one copy of the app.
- **If a step fails,** the script says what to do and where its log file is. You can run it again at any time.
- **What it changes:** it installs the app. On Windows it also opens the firewall for the app, so that devices on the same network can reach it, on public networks too. Removing the app closes the firewall again. If you built our own monitor driver, that is installed too, with a certificate for it. [SECURITY.md](SECURITY.md) says more about both. What the script needs for building stays in one folder that you may delete: `%LOCALAPPDATA%\XrraDisplaySetup` on Windows, `~/Library/Caches/XrraDisplaySetup` on a Mac.
- **Remove it** like any other app. On Windows, "Parsec Virtual Display Driver" has its own entry in the list of apps.

### By hand, and on Linux

You need [Node.js](https://nodejs.org) 22.12 or newer, and on a Mac Apple's command line tools (`xcode-select --install`).

```sh
npm install
npm run installer      # makes the installer for this system in apps/desktop/release
```

`npm start` runs it without installing.

**Windows.** If you build [our own monitor driver](apps/desktop/native/windows/README.md) first, it becomes part of the installer and of what the script above makes. It fits the size of every device exactly. Parsec's has a fixed list of sizes.

**macOS.** The app is not signed by a registered developer, so an app copied from another Mac has to be approved under System Settings, Privacy & Security. After each new build, remove the old entry in both lists of permissions and add it again.

**Linux.** With X11, monitors need a free output on the graphics card, and input needs `libXtst`. On Wayland, Sway can add monitors, and Hyprland should be able to but has not been tried. The system then asks which screen to send: pick the new one, because the app cannot tell if it is another. Other Wayland desktops can only copy, and input from devices does not work on any of them.

## Use

### With the app

1. Start the app on the computer and connect the device to the same Wi-Fi.
2. Point the device's camera at the code and open the link.
3. Drag windows onto the new monitor. On Windows and the Mac, **Move it on the desktop** in the app opens the system's display settings, where you choose which side it is on. On Linux, use the display settings of your desktop.

On the device, the small handle at the edge opens its controls: keyboard, special keys, full screen, size, quality, sound and touch behaviour. On an iPad, add the page to the Home Screen from that panel to use the whole screen.

**No camera?** Type the address shown in the app. Both screens then show six digits, and you press Allow on the computer if they match.

**Android on a cable.** Install Google's platform tools (`adb`), turn on USB debugging on the device, and choose **Android on USB** in the app.

### Only with a browser

This shows a copy of a screen or window, and the device can only watch.

1. On the computer, open <https://xrra-display.vercel.app/host> in Chrome, Edge or Firefox, press **Choose what to share** and pick a screen or window.
2. On the device, scan the code, or open <https://xrra-display.vercel.app> and type it. If you typed it, press **Allow** on the computer when both show the same six digits.
3. Leave the page open on the computer. Closing it ends the picture.

## When something is wrong

| What you see                              | What to do                                                                                                                                                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The page does not open on the device      | In the app, keep **Add a screen** open: it soon says what is in the way, and **Check connection** shows all it knows. Guest Wi-Fi usually keeps devices apart                                |
| It connects but scrolling is not smooth   | Move closer to the router, or choose Balanced. Tap the device's name in the app: with a direct connection it says whether the graphics chip or the processor encodes the picture             |
| Another computer answers instead of yours | If you installed the app again or want to use the other computer, tap **Pair with it** and compare the digits. Otherwise do not: your device reconnects by itself when your computer is back |
| The picture is dark on a Mac              | Turn on Screen & System Audio Recording and restart the app                                                                                                                                  |
| The screen goes to sleep                  | Browsers cannot always prevent that on a plain Wi-Fi connection. Set Auto-Lock to Never while you use it                                                                                     |
| Anything else                             | In the app: Settings, **Copy report**. It contains no passwords or pictures                                                                                                                  |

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
PWSH=/path/to/pwsh npm run check                # also the setup on Windows, if PowerShell 7 is not in /usr/bin
npm run build && npm run test:e2e               # the real thing, on Linux with Xorg's dummy driver
E2E_FIREFOX=/path/to/firefox npm run test:e2e   # also in Firefox, and in WebKitGTK if webkit2gtk-driver and xvfb are installed
E2E_URL=https://… node tests/e2e/web.mjs        # the same against a deployed copy
```

[docs/DESIGN.md](docs/DESIGN.md) explains how it is built and why, and [docs/research](docs/research) holds the survey of Duet Display, Luna Display, spacedesk, Splashtop, Sidecar and the others that it is based on.

MIT licence. Copyright 2026 Philip Racusin. The app contains software and a font of others; their licences are in its settings, and on the website at `/licenses.txt`.
