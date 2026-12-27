# Virtual monitors on Windows

Our own indirect display driver, the scripts that install it, and the probes that test it. The app talks to
it from `apps/desktop/src/displays/windows*.ts`.

**State: built, installed and tested on real Windows, but only on Windows Server 2022 (build 20348) inside an
emulated PC without a graphics card.** Never on Windows 10 or 11, a real PC, or an ARM PC. See
[What has been tested](#what-has-been-tested).

**Known problem: with this driver, that Windows crashed three times** while three monitors came, went and changed size.
See [The crash](#the-crash). Until it is understood, use Parsec's driver for work you care about.

## How it works

- `driver/` is a user-mode (UMDF 2.25) driver on Microsoft's IddCx 1.4, for Windows 10 1903 and newer. It adds
  one virtual graphics card with up to 16 monitors.
- The app opens the device interface `{d67949af-2158-4651-964c-2fbfa7c6790a}` and sends the requests in
  `driver/Protocol.h`: `VERSION`, `ADD`, `REMOVE` and `QUERY`.
- A mode is any even size from 320 to 4096 pixels (the longer side up to 8192) at 24 to 240 Hz. For any size a
  monitor did not come with, the app unplugs it for a moment and adds it again, because Windows refuses new modes
  for a monitor that is plugged in (`IddCxMonitorUpdateModes` failed for every reason and list, even an unchanged one).
- So that turning a tablet does not unplug its monitor, `ADD` also takes the size when it is held the other way.
  Without one the driver assumes the same size turned, which is right for a full-screen page. In a browser tab the
  bars take their part off the height either way. There the app learns the second size at the first turn, which
  still unplugs the monitor once each time the app runs.
- A monitor's id is a hash of the device's key. It is the serial number in the EDID and picks the connector,
  so Windows recognises the monitor and puts it back where it was.
- A monitor belongs to the handle that added it. Windows closes the handles of a dead process, so monitors go
  away with the app even after a crash. There is no keepalive.
- The driver takes frames and hands them straight back, because Windows only keeps drawing a monitor whose
  frames are consumed. The app captures the picture through the normal screen capture API.

## Build

On Windows with Visual Studio 2022 (C++ tools, plus the ARM64 ones for `arm64`) and the Windows Driver Kit
10.0.22621 or newer:

```powershell
powershell -ExecutionPolicy Bypass -Command ".\driver\build.ps1 -Arch x64,arm64 -Version 1.0.1.0"
```

Without an installed Driver Kit, unpack Microsoft's NuGet package `Microsoft.Windows.WDK.x64` (`.arm64` for
`arm64`), which has its own licence to accept, and pass its `c` folder. Take 10.0.28000.3231 or newer: the
10.0.26100 packages we looked at carry pre-release terms, which exclude a live operating environment. Visual
Studio Build Tools with the C++ tools and a Windows SDK are then enough:

```powershell
powershell -ExecutionPolicy Bypass -File driver\build.ps1 -Arch x64 -Version 1.0.1.0 -Wdk C:\wdk\c
```

The result is `dist/`, which git ignores:

```
dist/common.ps1  install.ps1  uninstall.ps1
dist/x64/XrraDisplay.inf    XrraDisplay.dll  XrraDisplay.cat
dist/arm64/XrraDisplay.inf  XrraDisplay.dll  XrraDisplay.cat
```

The installer must ship this folder unchanged as `resources/windows`. `install.ps1` looks for `common.ps1` and
the architecture folders next to itself. Changing the `.inf` or `.dll` afterwards, signing the `.dll` included,
breaks the catalog, which holds their hashes.

## Install and uninstall

Both scripts need administrator rights and Windows PowerShell 5.1, ask nothing, and can be run again. The app
starts `install.ps1` itself with one UAC prompt, and its uninstaller runs `uninstall.ps1`.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -AppExe "C:\path\Xrra Display.exe"
powershell -NoProfile -ExecutionPolicy Bypass -File uninstall.ps1
```

| Code | Meaning                                            |
| ---- | -------------------------------------------------- |
| 0    | done                                               |
| 3010 | done, but Windows must restart                     |
| 1    | unexpected error                                   |
| 2    | not elevated                                       |
| 3    | files missing                                      |
| 4    | could not sign                                     |
| 5    | Windows refused the driver, or could not delete it |
| 6    | the device did not start                           |
| 7    | Windows too old, or no driver for this processor   |

The log is `C:\Windows\Logs\XrraDisplay.log`. After a failure its last line gives the reason, which the app shows.

`-AppExe` adds inbound TCP and UDP rules for that program, from the local subnet only, on every network profile.
It also removes older inbound rules for the program, because the blocking ones Windows adds when its question
is dismissed would win over ours. Without `-AppExe` the firewall is left alone.

With `-FirewallOnly` it stops after that and touches neither the driver nor the certificates. The app's button
"Let devices in" uses this, because someone who presses it has not asked for a driver.

The catalog is made by `Inf2Cat` at build time and only signed on the PC. Making it there with `New-FileCatalog`
would leave out the attributes that tie a catalog to a driver package. The package is installed with
`UpdateDriverForPlugAndPlayDevices`; `pnputil` is used to delete it.

## Security

- **No certificate of ours that others could abuse.** Each PC makes its own certificate, signs one catalog and
  deletes the private key, which was never exportable. The public half goes into the machine's Trusted Root and
  Trusted Publishers. Without the key nothing else can be signed, so trusting it trusts that one catalog.
- The certificate is limited to code signing and cannot issue others. Uninstalling removes it.
- **User mode.** A fault in the driver ends its host process, not Windows.
- **Who may use the device:** the system, administrators, and people signed in at the PC. Services and network
  logons may not. One program cannot change or remove another's monitors.
- **Before signing,** the files are copied to a folder only administrators can write to. That does not help if
  they were changed before: with a per-user install, malware already running as that user could replace the
  scripts or the driver and wait for the UAC prompt. A per-machine install in Program Files closes that gap.

## Limits

- Smart App Control will probably block the driver, since no known company signed it. The installer says so.
- A policy that forces PowerShell's `AllSigned` stops the scripts.
- Windows chooses the graphics card that draws the monitors. If that one fails three times in a row, the driver
  asks for another.
- Remote Desktop replaces the PC's monitors with its own, so ours are not usable in such a session.

## The crash

Stop code 0x3B (`SYSTEM_SERVICE_EXCEPTION`), an access violation in the process `dwm.exe`. All three dumps point to the
same instruction in Microsoft's `dxgkrnl.sys` (10.0.20348.143):
`MANAGEDPRIMARIESTRACKER::RestoreManagedPrimaryState+0x104`, in the part that decides what may draw on a monitor. Our
driver runs in user mode and is not on that stack, so the code at fault is not ours. Something it does may still lead
there.

It does not happen every time. It came twice in `display-probe.mjs` and once in a script with the first of its steps.
Afterwards the same probe ran three times without a crash, and so did 8 rounds in which three monitors came, changed size
and left. Parsec's driver went through those 8 rounds and through six repeats of the first steps without a crash. That
is too little to say whether our driver is the cause.

That copy of Windows is from August 2021 and had no updates. Next steps: the same test on an updated Windows 10 or 11,
and on a PC with a graphics card.

## What has been tested

"Windows" here means Windows Server 2022 (build 20348) in an emulator without a graphics card.

| Part                       | What was done                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Driver build, INF, catalog | Built on Windows with Microsoft's compiler for x64 and ARM64. Only x64 was run.                                                                                                                                                                                                                                                                                                         |
| Signing, install, update   | `install.ps1` ran on Windows, also over an older version. Windows accepted the signature.                                                                                                                                                                                                                                                                                               |
| Monitors                   | `display-probe.mjs` on Windows: adding, resizing, turning, scaling, 16 at once, a restarted driver, a killed owner, no leaks. Of the last three runs two passed all 36 checks. In the third, Windows refused to extend the desktop onto a new monitor (code 31) near the end, and `input-probe.mjs` failed right after it. Also 84 monitors in a row with three restarts of the driver. |
| Driver logic               | Runs against a stand-in for UMDF and IddCx, under Wine with real Direct3D 11: ownership, limits, lost swap chains, six threads adding and removing. Five bugs put in on purpose were all found. The stand-in is not in this repository.                                                                                                                                                 |
| EDID                       | Passes `edid-decode --check`.                                                                                                                                                                                                                                                                                                                                                           |
| Backends                   | Unit tests against a fake Windows that behaves as the real one did: `apps/desktop/test/windows-*.test.ts`.                                                                                                                                                                                                                                                                              |
| Electron 45.8.2            | Its manifest makes it per-monitor DPI aware (`true/pm`), so positions are physical pixels.                                                                                                                                                                                                                                                                                              |
| **Not tested**             | Windows 10 and 11, a physical PC, any graphics card, ARM64.                                                                                                                                                                                                                                                                                                                             |

The probes need a PC you can spare, since they move the pointer, type and rearrange monitors. From an
administrator prompt, after building and installing: `node display-probe.mjs`, `node input-probe.mjs`,
`setup-probe.ps1 -Expect Installed`.
