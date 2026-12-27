# Windows 10/11: virtual monitors + input injection (researched 2026-12-26)

Scope: Electron (Node main), FFI via `koffi`, no own driver. **Nothing here was run on Windows.** "Verified" = read in source/binaries/MS docs. Runtime behaviour not stated by a source is marked **UNVERIFIED**. x64 offsets were computed with mingw-w64 `offsetof`.

Commits read: VDD `dc71c43`, Virtual-Driver-Control `072b47b`, parsec-vdd `57a0c0d`, SudoVDA `a4b09fa`, Apollo `adc5c5a`, virtual-display-rs `22fcd2e`, SetDPI `fb11d54`. Apollo/Sunshine are GPL-3: use as protocol reference, **do not copy code**.

## 0. Recommendation

- **Primary: SudoVDA.** Per-monitor add/remove by GUID with arbitrary W×H×Hz in one IOCTL, no admin at runtime, stable per-device monitor identity, crash-safe watchdog.
- **Fallback: Parsec VDD 0.45.** Microsoft (WHCP) signed, no certificate import, independent hotplug. Custom modes are weak (5 global slots, admin + adapter restart) and redistribution is not granted.
- ARM64: neither has a binary; only MttVDD does.

Open decisions for the project owner (not engineering facts):
1. SudoVDA is **self-signed**; install adds its cert to machine `Root` + `TrustedPublisher`. Whoever holds that key can sign code the machine trusts. Disclose it and make install opt-in.
2. SudoVDA licensing is an informal README line, with no LICENSE file; the binary (07/2025) is newer than public source (04/2025). Ask SudoMaker before bundling.

| | SudoVDA | Parsec VDD | MttVDD (VDD) | virtual-display-rs | usbmmidd_v2 |
|---|---|---|---|---|---|
| Signature | self-signed | MS WHCP | SignPath Foundation (GlobalSign) | project cert | MS WHCP |
| License | "MIT and CC0/PD" (README) | proprietary | MIT | MIT | zlib-like + ad-page clause |
| Per-monitor hotplug | yes | yes | **no** (global reload) | yes | yes (1/0) |
| Arbitrary mode per monitor | yes, at add | no | no (global list) | yes | no |
| Max | 10 (registry) | 16 (8 advised) | no hard cap found | 10 | 4 |
| Arch | x64 | x64 | x64, ARM64 | x64 | x86, x64 |

## 1. SudoVDA (primary)

- Source: <https://github.com/SudoMaker/SudoVDA> (no releases). License text: "MIT and CC0 or Public Domain (for changes I made, please consult Microsoft for their license), choose the least restrictive option."
- Binary: inside <https://github.com/ClassicOldSong/Apollo/releases/download/v0.4.6/Apollo-0.4.6.exe> (sha256 `42b2aefaacb3474511517a56b96ee9f0517f30ac38b5dd2fda9fd5b478f5021a`), folder `drivers/sudovda/`:

| file | sha256 |
|---|---|
| SudoVDA.dll (83216 B) | `47ee263cb5de9382c6630a2d7f3dafec4a49419f953beec869ca5dd0c460ff63` |
| SudoVDA.inf | `ad69ac682756f0cf339b081fac7e6e8159fdf2ca01ca69df8945c7246c286925` |
| sudovda.cat | `2f9189de5604bec9d86f51640cc540639e394d9ad0f8e689129375e95f2d22f8` |
| sudovda.cer | `6accdcd519f6179d967db4eaa20ecf25a732ba30e87f4cffebc768b2c13c9007` |

- Cert: `CN=sudovda@su.mk`, self-signed, 2025-07-13 → 2030-07-13, EKU codeSigning. DriverVer `07/14/2025,1.10.9.289`. UMDF 2.25, `IddCx0102`, amd64.
- INF security `D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;WD)`: any user can open it.
- UMDF, so test-signing mode is not needed (Apollo ships exactly this); Secure Boot / 25H2 install **UNVERIFIED** here.

### Install / uninstall (elevated; nefconc ships alongside)
```bat
certutil -addstore -f root "sudovda.cer"
certutil -addstore -f TrustedPublisher "sudovda.cer"
nefconc.exe --remove-device-node --hardware-id root\sudomaker\sudovda --class-guid "4D36E968-E325-11CE-BFC1-08002BE10318"
nefconc.exe --create-device-node --class-name Display --class-guid "4D36E968-E325-11CE-BFC1-08002BE10318" --hardware-id root\sudomaker\sudovda
nefconc.exe --install-driver --inf-path "SudoVDA.inf"
:: uninstall
nefconc.exe --remove-device-node --hardware-id root\sudomaker\sudovda --class-guid "4D36E968-E325-11CE-BFC1-08002BE10318"
pnputil /enum-drivers   &:: find oemNN.inf for SudoVDA.inf, then:
pnputil /delete-driver oemNN.inf /uninstall /force
certutil -delstore root sudovda@su.mk && certutil -delstore TrustedPublisher sudovda@su.mk
```
(Last two lines are cleanup additions, not in Apollo's `uninstall.bat`; **UNVERIFIED**.)

### Protocol (`Common/Include/sudovda-ioctl.h`)
Interface GUID `{e5bcc234-1e0c-418a-a0d4-ef8b7501414d}`; hardware id `root\sudomaker\sudovda`.

| IOCTL | CTL_CODE fn | value | in | out |
|---|---|---|---|---|
| ADD | 0x800 | `0x00222000` | ADD_PARAMS (56) | ADD_OUT (12) |
| REMOVE | 0x801 | `0x00222004` | GUID (16) | – |
| SET_RENDER_ADAPTER | 0x802 | `0x00222008` | LUID (8) | – |
| GET_WATCHDOG | 0x803 | `0x0022200C` | – | {UINT Timeout; UINT Countdown} |
| DRIVER_PING | 0x888 | `0x00222220` | – | – |
| GET_PROTOCOL_VERSION | 0x8FF | `0x002223FC` | – | {u8 Major, Minor, Incremental; bool TestBuild} |

```c
typedef struct { UINT Width; UINT Height; UINT RefreshRate; GUID MonitorGuid;
                 CHAR DeviceName[14]; CHAR SerialNumber[14]; } VIRTUAL_DISPLAY_ADD_PARAMS;
// offsets 0,4,8,12,28,42 ; size 56
typedef struct { LUID AdapterLuid; UINT TargetId; } VIRTUAL_DISPLAY_ADD_OUT; // 0,8 ; size 12
// current version {0,2,1,true}; compatible iff Major equal && clientMinor <= driverMinor
```

Behaviour (`Driver.cpp`):
- `RefreshRate < 1000` is ×1000, so Hz or mHz both work. Legacy (non-HDR) path rounds to Hz.
- Each monitor gets its own `IddCxMonitorArrival`/`Departure`; others are not touched.
- `MonitorGuid` → EDID serial (`Data1`) + ContainerId; with `DeviceName`/`SerialNumber` (13 chars + NUL) Windows remembers layout/DPI per identity. **Persist one GUID per client device.**
- ADD with an existing GUID returns the existing LUID/TargetId (idempotent; does not change mode). To change mode: REMOVE then ADD.
- ADD: `STATUS_TOO_MANY_NODES` when full. REMOVE: `STATUS_NOT_FOUND` for unknown GUID.
- Preferred mode = requested one; also lists standard modes plus 50/75/125/150 % scales and 2× refresh.
- **Watchdog:** default 3 s, decremented each second, reset by any IOCTL except GET_WATCHDOG. At 0 **all** monitors are removed. Ping every `Timeout*1000/3` ms (Apollo gives up after >3 failures). A blocked Node event loop can trip it: ping from a `worker_thread`.
- Registry `HKLM\SOFTWARE\SudoMaker\SudoVDA` (read at driver load): `gpuName` SZ, `maxMonitors` DWORD (10), `watchdog` (3; 0 disables), `sdrBits` 8/10, `hdrBits` 10/12.
- HDR: Apollo documents full HDR only on Win11 24H2, none on Win10.

### koffi sketch (untested)
Device enumeration uses standard cfgmgr32 calls (not from the SudoVDA source; **UNVERIFIED**). Handle is opened without OVERLAPPED so synchronous DeviceIoControl is valid.
```js
const koffi = require('koffi');
const k32 = koffi.load('kernel32.dll'), cm = koffi.load('cfgmgr32.dll');
const CreateFileW = k32.func('void* __stdcall CreateFileW(str16 n, uint32 acc, uint32 share, void* sa, uint32 disp, uint32 fl, void* tmpl)');
const DeviceIoControl = k32.func('bool __stdcall DeviceIoControl(void* h, uint32 code, const void* i, uint32 il, _Out_ void* o, uint32 ol, _Out_ uint32* ret, void* ov)');
const ListSize = cm.func('uint32 __stdcall CM_Get_Device_Interface_List_SizeW(_Out_ uint32* len, const void* guid, str16 id, uint32 flags)');
const List = cm.func('uint32 __stdcall CM_Get_Device_Interface_ListW(const void* guid, str16 id, _Out_ void* buf, uint32 len, uint32 flags)');

function guidBytes(s) {                       // Data1..3 little-endian, Data4 as written
  const h = Buffer.from(s.replace(/[{}-]/g, ''), 'hex');
  return Buffer.concat([Buffer.from(h.subarray(0,4)).reverse(), Buffer.from(h.subarray(4,6)).reverse(),
                        Buffer.from(h.subarray(6,8)).reverse(), h.subarray(8)]);
}
function openSudo() {
  const g = guidBytes('e5bcc234-1e0c-418a-a0d4-ef8b7501414d'), len = [0];
  if (ListSize(len, g, null, 0) || len[0] <= 1) throw new Error('driver not present');
  const buf = Buffer.alloc(len[0] * 2);
  if (List(g, null, buf, len[0], 0)) throw new Error('enumeration failed');
  const h = CreateFileW(buf.toString('utf16le').split('\0')[0], 0xC0000000, 3, null, 3, 0x80, null);
  if (koffi.address(h) === 0xffffffffffffffffn) throw new Error('open failed');
  return h;
}
function ioctl(h, code, input = null, outLen = 0) {
  const out = outLen ? Buffer.alloc(outLen) : null, ret = [0];
  if (!DeviceIoControl(h, code, input, input?.length ?? 0, out, outLen, ret, null)) throw new Error('ioctl ' + code.toString(16));
  return out;
}
function addDisplay(h, {width, height, hz, guid, name, serial}) {
  const p = Buffer.alloc(56);
  p.writeUInt32LE(width, 0); p.writeUInt32LE(height, 4); p.writeUInt32LE(hz, 8);
  guidBytes(guid).copy(p, 12); p.write(name.slice(0, 13), 28, 13, 'ascii'); p.write(serial.slice(0, 13), 42, 13, 'ascii');
  const o = ioctl(h, 0x222000, p, 12);
  return { luid: Buffer.from(o.subarray(0, 8)), targetId: o.readUInt32LE(8) };
}
const removeDisplay = (h, guid) => ioctl(h, 0x222004, guidBytes(guid));
const ping = h => ioctl(h, 0x222220);
```

## 2. Parsec VDD (fallback)

Reference: <https://github.com/nomi-san/parsec-vdd> (its code is MIT; the driver is not).
- Download: <https://builds.parsec.app/vdd/parsec-vdd-0.45.0.0.exe> (517256 B, sha256 `e23332448fdaf5aa017cb308db5ef6855fac526a7ded05d80c039404126d5362`); older `-0.41.0.0.exe` (Win10 19H2, 224552 B, sha256 `317977c5abd58f1c3f7b27ef7f96947efd07e6d35b27e415cea5daa6007629b1`), `-0.38.0.0.exe` (1607). 0.45 targets Win10 21H2+. NSIS, `/S` = silent.
- **Tried on Windows Server 2022 (20348.169), emulated, no graphics card:** 0.41 works. 0.42, 0.45 and 0.46 (of 10 December 2026) install but do not start: device problem 31, UMDF error `0xD000000D`. The same is reported for 0.45 on Windows 10 19041 ([#122](https://github.com/nomi-san/parsec-vdd/issues/122)) and on Server 2022 ([#97](https://github.com/nomi-san/parsec-vdd/issues/97)), while others run it on Windows 11 25H2 ([#123](https://github.com/nomi-san/parsec-vdd/issues/123)). Installing 0.41 over a 0.45 that does not start works. It leaves two devices, both running 0.41, and the uninstaller removes both. An entry for 0.45 without a program behind it stays in the list of apps.
- `mm.cat` signed by *Microsoft Windows Hardware Compatibility Publisher*. x64 only.
- No redistribution grant found (absence of evidence, **UNVERIFIED**): treat as not redistributable; download from Parsec at install time.
```bat
nefconw.exe --remove-device-node --hardware-id Root\Parsec\VDA --class-guid "4D36E968-E325-11CE-BFC1-08002BE10318"
nefconw.exe --create-device-node --class-name Display --class-guid "4D36E968-E325-11CE-BFC1-08002BE10318" --hardware-id Root\Parsec\VDA
nefconw.exe --install-driver --inf-path ".\driver\mm.inf"
:: uninstall: remove-device-node, then
nefconw.exe --uninstall-driver --inf-path ".\driver\mm.inf"
```
Protocol (`core/parsec-vdd.h`, `docs/PARSEC_VDD_RE.md`):
- Interface GUID `{00b41627-04c4-429e-a26e-0265cf50c8fa}`; monitor id `MONITOR\PSCCDD0`. Open: `GENERIC_READ|WRITE`, share RW, `OPEN_EXISTING`, flags `NORMAL|NO_BUFFERING|OVERLAPPED|WRITE_THROUGH`; use overlapped I/O with timeout (≥4 s).
- Input buffer is always 32 zeroed bytes.

| op | code | data |
|---|---|---|
| ADD | `0x0022E004` | out DWORD index |
| REMOVE | `0x0022A008` | in: index as 16-bit big-endian at bytes 0–1 |
| UPDATE (keepalive) | `0x0022A00C` | – |
| VERSION | `0x0022E010` | out DWORD (45) |
| SET_RENDER_ADAPTER | `0x0022A014` | in: LUID at bytes 1–8 |

- Keepalive: header says <100 ms; RE doc: Parsec pings ~200 ms and the first monitor drops ~1.0–1.1 s after the last ping, then one every ~3 s. Closing the handle does not remove. Use 100 ms. Confirmed on real Windows, where `EnumDisplaySettingsEx` blocked for up to 1.7 s while monitors changed: a timer in the main thread is not enough.
- Serialize ADD/REMOVE with ~3 s spacing. Display target id = `0x100 + index`.
- Custom modes: `HKLM\SOFTWARE\Parsec\vdd\0`..`4` with REG_DWORD `width`,`height`,`hz`. Max 5, global, integer Hz, admin to write, read at adapter init (restart adapter). Parsec's own app overwrites slots.
- Quirk: removing a middle display makes Win10 pick another saved layout; remove newest first when possible. No HDR.

## 3. VirtualDrivers/Virtual-Display-Driver (MttVDD)

<https://github.com/VirtualDrivers/Virtual-Display-Driver> (the itsmikethetech URL serves the same repo). MIT. Latest **26.12.3** (2026-12-03), IddCx 1.11 build; Control app 2.0.1.

| asset | size | sha256 |
|---|---|---|
| `VirtualDisplayDriver-x64.Driver.Only.zip` | 189381 | `9238068c6288e05445381e7bfb111d71e1a554d44f5f9293d5156d181c83c066` |
| `VirtualDisplayDriver-ARM64.Driver.Only.zip` | 186428 | `7cab01391c58219fd37d04d01114a1f9b55241c321b3b0b074ffbaa3868c2274` |
| `VirtualDriverControl-2.0.1-x64.exe` | ~106 MB | `875b905fdc1b4b589f99bf96cdfa31cb3b813e7755738645326cee80e275f1cc` (not downloaded) |

URL: `.../releases/download/26.12.3/<asset>`. Zip: `MttVDD.{cat,dll,inf}`, `vdd_settings.xml`.
- cat+dll signed by **SignPath Foundation** → GlobalSign (not Microsoft attestation/WHQL). No test-signing needed (UMDF); for silent install import the signer into `LocalMachine\TrustedPublisher`. 25H2/Secure Boot install **UNVERIFIED**. INF: `Root\MttVDD`, Class Display, UMDF 2.25, `IddCx0102`. May need VC++ redistributable.
```powershell
# trust publisher (as in "Community Scripts/silent-install.ps1")
$c = [System.Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
$c.Import([IO.File]::ReadAllBytes("$d\mttvdd.cat"))
$s = [System.Security.Cryptography.X509Certificates.X509Store]::new('TrustedPublisher','LocalMachine')
$s.Open('ReadWrite'); $c | % { $s.Add($_) }; $s.Close()
# files to C:\VirtualDisplayDriver (keep existing vdd_settings.xml); HKLM\SOFTWARE\MikeTheTech\VirtualDisplayDriver VDDPATH=<dir>
.\nefconc.exe install "$d\MttVDD.inf" "Root\MttVDD" --no-duplicates --remove-duplicates   # exit 3010 = reboot
# uninstall
.\nefconc.exe --remove-device-node --hardware-id 'Root\MttVDD' --class-guid '4D36E968-E325-11CE-BFC1-08002BE10318'
pnputil /delete-driver oemNN.inf /uninstall /force     # oemNN from pnputil /enum-drivers
# restart adapter
pnputil /disable-device "ROOT\DISPLAY\000X"; Start-Sleep 2; pnputil /enable-device "ROOT\DISPLAY\000X"
```
nefcon: <https://github.com/nefarius/nefcon/releases/download/v1.17.40/nefcon_v1.17.40.zip> sha256 `812bae7ed7dfb7d6d2284bc7de2f8ccebc92ed2a0b1ae893c53b337096e50c1a` (value taken from Control source, not re-hashed).

### Settings `C:\VirtualDisplayDriver\vdd_settings.xml`
```xml
<vdd_settings>
  <monitors><count>1</count></monitors>                 <!-- 0 is clamped to 1 -->
  <gpu><friendlyname>default</friendlyname></gpu>
  <global><g_refresh_rate>60</g_refresh_rate>...</global>  <!-- integers; applied to all resolutions -->
  <resolutions>
    <resolution><width>2732</width><height>2048</height><refresh_rate>60</refresh_rate></resolution> <!-- this order; refresh may be decimal -->
  </resolutions>
  <logging><SendLogsThroughPipe/><logging/><debuglogging/></logging>
  <colour><SDR10bit/><HDRPlus/><ColourFormat>RGB|YCbCr444|YCbCr422|YCbCr420</ColourFormat></colour>
  <cursor><HardwareCursor/><CursorMaxX>128</CursorMaxX><CursorMaxY>128</CursorMaxY><AlphaCursorSupport/><XorCursorSupportLevel>2</XorCursorSupportLevel></cursor>
  <edid><CustomEdid/><CustomDisplayId/><PreventSpoof/><EdidCeaOverride/></edid>
  <iddcx><D3D12SwapChain/><VirtualI2c/><StaticDesktopReencodeFrameCount/></iddcx>
  <edid_integration><enabled/><auto_configure_from_edid/><edid_profile_path/><override_manual_settings/><fallback_on_error/></edid_integration>
  <hdr_advanced>
    <hdr10_static_metadata><enabled/><max_display_mastering_luminance/><min_display_mastering_luminance/><max_content_light_level/><max_frame_avg_light_level/></hdr10_static_metadata>
    <color_primaries><enabled/><red_x/><red_y/><green_x/><green_y/><blue_x/><blue_y/><white_x/><white_y/></color_primaries>
    <color_space><enabled/><gamma_correction/><primary_color_space/><enable_matrix_transform/></color_space>
  </hdr_advanced>
  <auto_resolutions><enabled/><source_priority/>
    <edid_mode_filtering><min_refresh_rate/><max_refresh_rate/><exclude_fractional_rates/><min_resolution_width/><min_resolution_height/><max_resolution_width/><max_resolution_height/></edid_mode_filtering>
    <preferred_mode><use_edid_preferred/><fallback_width/><fallback_height/><fallback_refresh/></preferred_mode>
  </auto_resolutions>
  <color_advanced>
    <bit_depth_management><auto_select_from_color_space/><force_bit_depth/><fp16_surface_support/></bit_depth_management>
    <color_format_extended><sdr_white_level/></color_format_extended>
  </color_advanced>
</vdd_settings>
```
(Element names only for brevity in the empty tags; defaults are in the shipped XML.) Modes are **global** to all monitors, ≤100 distinct, fallback 1920×1080@60. Loaded only at device add. Add a runtime resolution = edit XML, then restart the adapter. Legacy `option.txt`: count line, then `w,h,hz`.

### Pipe `\\.\pipe\MTTVirtualDisplayPipe`
SDDL `D:(A;;GA;;;WD)` (no elevation), message mode, one command per connection, **UTF-16LE**, ≤127 chars, server disconnects after.

`PING`→ASCII `PONG` · `RELOAD_DRIVER` · `SETDISPLAYCOUNT n` · `SETGPU "name"` · `GETSETTINGS`→`SETTINGS DEBUG=.. LOG=..` · `GETIDDCXFEATURES`→`IDDCX_FEATURES <bits> I2C 0|1` · `SETREENCODECOUNT n` · `D3DDEVICEGPU` · `IDDCXVERSION` · `GETASSIGNEDGPU` · `GETALLGPUS` · `LOG_DEBUG|LOGGING true|false` · `HDRPLUS|SDR10|CUSTOMEDID|PREVENTSPOOF|CEAOVERRIDE|HARDWARECURSOR true|false` (these six reload).

Bugs: `ReloadDriver(HANDLE hPipe)` passes the pipe handle to `WdfObjectGet_IndirectDeviceContextWrapper` as if it were a WDF object; consistent with the crash in [#351](https://github.com/VirtualDrivers/Virtual-Display-Driver/issues/351). `SETDISPLAYCOUNT` calls the same function, so it likely "works" by crashing and restarting the driver host, re-enumerating **all** monitors (inference, **UNVERIFIED**). Control refuses to send `RELOAD_DRIVER`, serializes commands with a 3 s cooldown, and notes replies are lost unless a read is already pending (Node `net` can't do that reliably). Prefer XML + `pnputil` restart. Hard monitor max: none found (Control UI clamps 0..16). README: uninstall before GPU driver updates.

### Others
- **virtual-display-rs** (MIT): pipe `\\.\pipe\virtualdisplaydriver`, JSON, frames terminated by `0x04`; types `Monitor{id,name?,enabled,modes:[{width,height,refresh_rates:[]}]}`, commands `Notify([Monitor]) | Remove([id]) | RemoveAll`, request `State`, event `Changed`. Good API, but last release v0.3.1, IddCx 1.4, self-signed, x64. Exact serde tagging: read `rust/driver-ipc/src/core.rs`.
- **usbmmidd_v2** <https://www.amyuni.com/downloads/usbmmidd_v2.zip> (199309 B, `629b51e9944762bae73948171c65d09a79595cf4c771a82ebc003fbba5b24f51`): WHCP signed, `deviceinstaller64 install usbmmidd.inf usbmmidd`, `enableidd 1|0`, max 4, 10 global `w,h` modes. License: "By using this software, you accept to be prompted with an advertisement page..." → rejected.
- IddSampleDriver forks: test-signed, `option.txt` only → rejected.

## 4. Display configuration (user32)

Docs: [SetDisplayConfig](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setdisplayconfig), [ChangeDisplaySettingsExW](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-changedisplaysettingsexw).

### x64 layouts (bytes)
```
DEVMODEW 220: dmDeviceName@0(WCHAR32) dmSize@68(u16) dmDriverExtra@70 dmFields@72(u32) dmPosition.x@76 .y@80
  dmDisplayOrientation@84 dmBitsPerPel@168 dmPelsWidth@172 dmPelsHeight@176 dmDisplayFlags@180 dmDisplayFrequency@184
DISPLAY_DEVICEW 840: cb@0 DeviceName@4(32w) DeviceString@68(128w) StateFlags@324 DeviceID@328(128w) DeviceKey@584(128w)
PATH_INFO 72: src.adapterId@0 src.id@8 src.modeInfoIdx@12 src.statusFlags@16 | tgt.adapterId@20 tgt.id@28 tgt.modeInfoIdx@32 | flags@68
MODE_INFO 64: infoType@0 id@4 adapterId@8 | sourceMode: width@16 height@20 pixelFormat@24 position.x@28 .y@32
DEVICE_INFO_HEADER 20: type@0 size@4 adapterId@8 id@16
SOURCE_DEVICE_NAME 84: viewGdiDeviceName@20
TARGET_DEVICE_NAME 420: monitorFriendlyDeviceName@36 monitorDevicePath@164
DM_POSITION 0x20, DM_PELSWIDTH 0x80000, DM_PELSHEIGHT 0x100000, DM_DISPLAYFREQUENCY 0x400000
CDS_UPDATEREGISTRY 1, CDS_NORESET 0x10000000, CDS_SET_PRIMARY 0x10; ENUM_CURRENT_SETTINGS -1
SDC: TOPOLOGY_EXTEND 0x4, USE_SUPPLIED 0x20, VALIDATE 0x40, APPLY 0x80, SAVE_TO_DATABASE 0x200, ALLOW_CHANGES 0x400
QDC_ONLY_ACTIVE_PATHS 2
```

### Sequence after ADD
1. Poll `GetDisplayConfigBufferSizes(2)` + `QueryDisplayConfig(2,…)` for `tgt.id == TargetId` and `tgt.adapterId == AdapterLuid` (backoff 20→320 ms, Apollo pattern). Retry on `ERROR_INSUFFICIENT_BUFFER`.
2. Not active → `SetDisplayConfig(0,null,0,null, 0x84)` (APPLY|TOPOLOGY_EXTEND; arrays must be NULL), poll again. This applies the *last saved extend* layout to all displays. If still inactive, supply paths with `0x4A0`/`0x6A0`.
3. `DisplayConfigGetDeviceInfo` type 1 (GET_SOURCE_NAME), `adapterId=src.adapterId`, `id=src.id` → `\\.\DISPLAYn`. Do not cache: `n` changes.
4. Position/size:
```js
const dm = Buffer.alloc(220);
dm.writeUInt16LE(220, 68);
dm.writeUInt32LE(0x20|0x80000|0x100000|0x400000, 72);
dm.writeInt32LE(x, 76); dm.writeInt32LE(y, 80);
dm.writeUInt32LE(w, 172); dm.writeUInt32LE(h, 176); dm.writeUInt32LE(hz, 184);
ChangeDisplaySettingsExW(gdiName, dm, null, 0x10000001 /*UPDATEREGISTRY|NORESET*/, null);
ChangeDisplaySettingsExW(null, null, null, 0, null);   // commit; 0 = DISP_CHANGE_SUCCESSFUL
```
The new monitor must touch at least one existing monitor. Primary is the one at (0,0). Detach: DM_POSITION with width=height=0.
Alternative (atomic): edit `position/width/height` in the queried arrays and `SetDisplayConfig(…, APPLY|USE_SUPPLIED|SAVE_TO_DATABASE|ALLOW_CHANGES = 0x6A0)`; `SAVE_TO_DATABASE` is only legal with USE_SUPPLIED.
Bounds: `EnumDisplaySettingsExW(gdiName, -1, dm, 0)` → position + size in physical px. `EnumDisplayDevicesW(null,i,…)` lists adapters (StateFlags: 1 attached, 4 primary); `EnumDisplayDevicesW(gdiName,0,…)` gives the monitor `DeviceID` (contains `PSCCDD0` for Parsec).
`ERROR_ACCESS_DENIED` when not on the console session (e.g. RDP).

### DPI scale per monitor (undocumented; [SetDPI](https://github.com/imniko/SetDPI/blob/master/DpiHelper.h))
```
steps = [100,125,150,175,200,225,250,300,350,400,450,500]
GET: header.type=-3, size=32; then int32 minScaleRel@20, curScaleRel@24, maxScaleRel@28
     recommended = steps[-min]; current = steps[-min+cur]
SET: header.type=-4, size=24; int32 scaleRel@20 = idx(wanted) - idx(recommended)
header.adapterId = SOURCE adapterId, header.id = SOURCE id; DisplayConfigGet/SetDeviceInfo
```
May break in any Windows release; treat failure as non-fatal.

### Mapping to Electron
- Chromium (`ui/display/win/display_info.cc`): `display.id = PersistentHash("%lu/%li/%u" % (adapterId.LowPart, adapterId.HighPart, targetId))`, fallback hash of `\\.\DISPLAYn`. Stable across reconfiguration, not reboots. Older Electron versions may differ (**UNVERIFIED**).
- Electron `desktopCapturer` computes `source.display_id` with the same function, so `source.display_id === String(display.id)`.
- Don't reimplement the hash. Match by physical bounds:
```js
const d = screen.getAllDisplays().find(d => {
  const r = screen.dipToScreenRect(null, d.bounds);          // Windows only
  return Math.abs(r.x - x) <= 1 && Math.abs(r.y - y) <= 1 && Math.abs(r.width - w) <= 1;
});
const src = (await desktopCapturer.getSources({types:['screen']})).find(s => s.display_id === String(d.id));
```
Wait for `screen` `display-added` / `display-metrics-changed` before matching.

## 5. Input

Run in a per-monitor-DPI-aware thread so all coordinates are physical px (Electron's manifest should already do this; **UNVERIFIED**).

### SendInput
`INPUT` 40 B: `type@0` (0 mouse, 1 kbd). Mouse: `dx@8 dy@12 mouseData@16 dwFlags@20 time@24 dwExtraInfo@32`. Key: `wVk@8 wScan@10 dwFlags@12 time@16 dwExtraInfo@24`.
Flags: MOVE 1, LDOWN 2, LUP 4, RDOWN 8, RUP 0x10, MDOWN 0x20, MUP 0x40, XDOWN 0x80, XUP 0x100, WHEEL 0x800, HWHEEL 0x1000, VIRTUALDESK 0x4000, ABSOLUTE 0x8000. Keys: EXTENDED 1, KEYUP 2, UNICODE 4, SCANCODE 8.

Absolute, whole virtual desktop (`0x8000|0x4000|0x0001`):
```js
const vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
// (X,Y) = desktop physical px (may be negative). Pixel-centre mapping to 0..65535:
const dx = Math.floor((X - vx + 0.5) * 65536 / vw);
const dy = Math.floor((Y - vy + 0.5) * 65536 / vh);
```
MS defines only "0..65535 maps onto the (virtual) desktop"; exact rounding is **UNVERIFIED** (common alternative `*65535/(vw-1)`): test edges.

```js
const SendInput = user32.func('uint32 __stdcall SendInput(uint32 n, const void* inputs, int cb)');
function mouse(flags, {dx=0, dy=0, data=0} = {}) {
  const b = Buffer.alloc(40);
  b.writeInt32LE(dx, 8); b.writeInt32LE(dy, 12); b.writeInt32LE(data, 16); b.writeUInt32LE(flags >>> 0, 20);
  return SendInput(1, b, 40) === 1;
}
function key(scan, up, extended) {          // scan = PS/2 set-1 code, derived from KeyboardEvent.code
  const b = Buffer.alloc(40); b.writeUInt32LE(1, 0);
  b.writeUInt16LE(scan, 10); b.writeUInt32LE(8 | (up ? 2 : 0) | (extended ? 1 : 0), 12);
  return SendInput(1, b, 40) === 1;
}
function text(str, send) {                  // UTF-16 code units; surrogate halves sent individually
  for (let i = 0; i < str.length; i++) for (const up of [0, 2]) {
    const b = Buffer.alloc(40); b.writeUInt32LE(1, 0);
    b.writeUInt16LE(str.charCodeAt(i), 10); b.writeUInt32LE(4 | up, 12); send(b);
  }
}
```
Wheel: `mouse(0x800,{data: ±120*n})` (+ = away from user); `0x1000` horizontal (+ = right); sub-120 deltas allowed. Extended keys: RCtrl, RAlt, Win, Menu, Insert, Delete, Home, End, PageUp/Down, arrows, numpad `/` and numpad Enter.

### Touch / pen (Windows 10 1809+)
```c
HSYNTHETICPOINTERDEVICE CreateSyntheticPointerDevice(POINTER_INPUT_TYPE type, ULONG maxCount, POINTER_FEEDBACK_MODE mode); // PT_TOUCH=2 (≤256), PT_PEN=3 (1); DEFAULT=1
BOOL InjectSyntheticPointerInput(HSYNTHETICPOINTERDEVICE, const POINTER_TYPE_INFO*, UINT32 count);
void DestroySyntheticPointerDevice(HSYNTHETICPOINTERDEVICE);
```
`ptPixelLocation` is relative to the **top-left of the virtual screen** ([docs](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-injectsyntheticpointerinput); Apollo subtracts `SM_X/YVIRTUALSCREEN`): pass `X - vx`, `Y - vy`.

```
POINTER_TYPE_INFO 152: type@0(u32), union@8
 POINTER_INFO 96 (offsets inside the union; add 8 for absolute):
  pointerType@0 pointerId@4 frameId@8 pointerFlags@12 sourceDevice@16 hwndTarget@24
  ptPixelLocation@32(x,y i32) ptHimetric@40 ptPixelRaw@48 ptHimetricRaw@56
  dwTime@64 historyCount@68 InputData@72 dwKeyStates@76 PerformanceCount@80(u64) ButtonChangeType@88
 TOUCH (144): touchFlags@96 touchMask@100 rcContact@104(l,t,r,b) rcContactRaw@120 orientation@136 pressure@140
 PEN   (120): penFlags@96 penMask@100 pressure@104 rotation@108 tiltX@112(i32) tiltY@116(i32)
So absolute in POINTER_TYPE_INFO: flags@20, x@40, y@44; touchMask@108, rcContact@112, orientation@144, pressure@148;
 penFlags@104, penMask@108, pen pressure@112, rotation@116, tiltX@120, tiltY@124.
POINTER_FLAG: INRANGE 2, INCONTACT 4, FIRSTBUTTON 0x10, SECONDBUTTON 0x20, PRIMARY 0x2000, CONFIDENCE 0x4000,
 CANCELED 0x8000, DOWN 0x10000, UPDATE 0x20000, UP 0x40000
TOUCH_MASK: CONTACTAREA 1, ORIENTATION 2, PRESSURE 4   PEN_MASK: PRESSURE 1, ROTATION 2, TILT_X 4, TILT_Y 8
PEN_FLAG: BARREL 1, INVERTED 2, ERASER 4
```
Ranges: pressure 0..1024, orientation/rotation 0..359, tilt −90..+90. Leave timestamps 0 (if you set one, rules get strict).

State sequences ([InjectTouchInput remarks](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-injecttouchinput), same model):

| event | flags |
|---|---|
| hover move | INRANGE\|UPDATE |
| down | INRANGE\|INCONTACT\|DOWN |
| move / hold | INRANGE\|INCONTACT\|UPDATE |
| up, still hovering | INRANGE\|UP |
| end hover | UPDATE |
| lift and leave | UP |
| cancel | CANCELED\|UP (or \|UPDATE) |

Rules:
- Each call carries **all** active contacts, packed contiguously (Apollo comment: Windows requires it). Unchanged ones resend UPDATE; DOWN/UP are one-shot, clear afterwards.
- The UP frame must use the same position as the last UPDATE, else `ERROR_INVALID_PARAMETER` and all contacts cancel.
- **Keepalive:** MS docs state no figure. Apollo: interactions "seem to be automatically cancelled by Windows if not repeated/updated within about a second"; it re-injects every **50 ms**. Do that while anything is in range/contact, and always send UP on disconnect.
- `WM_DISPLAYCHANGE` cancels all contacts: reset state after topology changes.
- `ERROR_NOT_READY` if two frames are <0.1 ms apart: retry.

### UIPI / desktops
- Injection only reaches equal or lower integrity; `SendInput` blocked by UIPI is **not** reported by return value or `GetLastError` ([docs](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)). Elevated windows ignore a non-elevated app.
- UAC secure desktop / lock screen unreachable from a normal user process. Apollo runs as a service and retries after `OpenInputDesktop`+`SetThreadDesktop`.
- Options: tell the user; run elevated (task scheduler); or `uiAccess=true` (needs signed exe in a secure location; **UNVERIFIED** here).

## 6. CI (GitHub Actions)

**No evidence found** of any project installing one of these drivers on a hosted Windows runner and asserting a new monitor. Checked: VDD `ci-validation.yml` (build/sign only), libdisplaydevice, Sunshine, RustDesk (only downloads usbmmidd for packaging), web search. So feasibility is **UNVERIFIED**; do not make tests depend on it.
Probe before relying: `windows-2022` and `windows-2025` jobs that install (WHCP-signed Parsec avoids trust prompts; SudoVDA needs the two certutil lines), then assert `Get-PnpDevice -Class Display` status OK, ADD, and a new active path in `QueryDisplayConfig`. Likely failure points: no console session/GPU (`ERROR_ACCESS_DENIED`, adapter not starting). Unit-test protocol encoders on any OS; keep real-driver tests on a self-hosted machine.

## 7. Windows Firewall

Default inbound is block; rules need admin. From [MS docs](https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/windows-firewall/rules): an admin who cancels the first-listen prompt gets block rules; a non-admin who is prompted gets **block rules whatever they click**; block beats allow. So create rules (elevated, once, e.g. in the same UAC step as driver install) **before the first listen**.
```powershell
$exe = "$env:LOCALAPPDATA\Programs\Xrra Display\Xrra Display.exe"   # resolve BEFORE elevating: the admin account may differ
Get-NetFirewallApplicationFilter -Program $exe -ErrorAction SilentlyContinue | Get-NetFirewallRule | Remove-NetFirewallRule
foreach ($p in 'TCP','UDP') {
  New-NetFirewallRule -DisplayName "Xrra Display ($p-In)" -Group "Xrra Display" -Direction Inbound -Action Allow `
    -Program $exe -Protocol $p -Profile Private,Domain -RemoteAddress LocalSubnet
}
```
```bat
netsh advfirewall firewall add rule name="Xrra Display" dir=in action=allow program="C:\Users\U\AppData\Local\Programs\Xrra Display\Xrra Display.exe" protocol=tcp enable=yes profile=private,domain remoteip=localsubnet
netsh advfirewall firewall add rule name="Xrra Display" dir=in action=allow program="C:\Users\U\AppData\Local\Programs\Xrra Display\Xrra Display.exe" protocol=udp enable=yes profile=private,domain remoteip=localsubnet
```
Rules bind to the full exe path: keep the install path stable across updates (no versioned folders). Home Wi-Fi marked *Public* will still block; detect (`Get-NetConnectionProfile`) and tell the user rather than opening Public by default.

## 8. Must test on real hardware
Win10 22H2 + Win11 24H2/25H2 with Secure Boot: silent install; add/remove 2+ monitors; watchdog after killing the app; layout/DPI restore with the same GUID; mouse edge pixels with a negative-origin monitor; touch keepalive; hybrid-GPU capture (SET_RENDER_ADAPTER); coexistence with an existing Apollo install (same SudoVDA device node: do not remove it on uninstall if you did not create it).
