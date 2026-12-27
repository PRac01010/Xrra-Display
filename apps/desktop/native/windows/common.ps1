# SPDX-License-Identifier: MIT
# Shared by install.ps1 and uninstall.ps1. Written for Windows PowerShell 5.1, which every Windows 10 and 11 has.

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
# Only the modules that come with Windows. Others could be planted by the user, or belong to PowerShell 7.
$env:PSModulePath = Join-Path $PSHOME 'Modules'

$HardwareId = 'Root\XrraDisplay'
$MonitorHardwareId = 'MONITOR\XRA0001'
$CertificateSubject = 'CN=Xrra Display driver (this PC only)'
$FirewallGroup = 'Xrra Display'
# Only administrators can write here, so nobody can plant a link for an elevated script to follow.
$LogFile = Join-Path $env:SystemRoot 'Logs\XrraDisplay.log'

$ExitOk = 0
$ExitFailed = 1
$ExitNotElevated = 2
$ExitFilesMissing = 3
$ExitSigning = 4
$ExitDriver = 5
$ExitDevice = 6
$ExitUnsupported = 7
$ExitReboot = 3010

class SetupError : Exception {
  [int] $Code
  SetupError([int] $code, [string] $message) : base($message) { $this.Code = $code }
}

function Write-Log([string] $Message) {
  $line = '{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $Message
  Write-Output $line | Out-Host
  Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
}

# Runs the script body and turns its outcome into an exit code and a last log line the app can show.
function Invoke-Setup([string] $Name, [scriptblock] $Body) {
  $principal = [Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    [Console]::Error.WriteLine('Administrator rights are needed.')
    exit $ExitNotElevated
  }
  if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) { Remove-Item $LogFile -Force }
  Write-Log "== $Name on Windows $([Environment]::OSVersion.Version)"
  $code = $ExitFailed
  try {
    $code = [int] (& $Body | Select-Object -Last 1)
    Write-Log "$Name finished with code $code"
  }
  catch {
    $failure = $_.Exception
    if ($failure -is [SetupError]) { $code = $failure.Code }
    Write-Log $_.ScriptStackTrace
    Write-Log "FAILED ($code): $($failure.Message)"
  }
  exit $code
}

function Import-DeviceApi {
  if ('XrraDisplay.Devices' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace XrraDisplay {
  public static class Devices {
    static readonly Guid DisplayClass = new Guid("4D36E968-E325-11CE-BFC1-08002BE10318");
    static readonly IntPtr Invalid = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    struct DevInfo { public int Size; public Guid Class; public uint Instance; public IntPtr Reserved; }

    [DllImport("setupapi.dll", SetLastError = true)]
    static extern IntPtr SetupDiCreateDeviceInfoList(ref Guid cls, IntPtr parent);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool SetupDiCreateDeviceInfoW(IntPtr set, string name, ref Guid cls, string description, IntPtr parent, uint flags, ref DevInfo info);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool SetupDiSetDeviceRegistryPropertyW(IntPtr set, ref DevInfo info, uint property, byte[] value, uint size);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool SetupDiGetDeviceRegistryPropertyW(IntPtr set, ref DevInfo info, uint property, out uint type, byte[] value, uint size, out uint needed);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern bool SetupDiCallClassInstaller(uint function, IntPtr set, ref DevInfo info);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr SetupDiGetClassDevsW(IntPtr cls, string enumerator, IntPtr parent, uint flags);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern bool SetupDiEnumDeviceInfo(IntPtr set, uint index, ref DevInfo info);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool SetupDiGetDeviceInstanceIdW(IntPtr set, ref DevInfo info, StringBuilder id, uint size, out uint needed);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
    [DllImport("newdev.dll", SetLastError = true)]
    static extern bool DiUninstallDevice(IntPtr window, IntPtr set, ref DevInfo info, uint flags, out bool reboot);
    [DllImport("newdev.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool UpdateDriverForPlugAndPlayDevicesW(IntPtr window, string hardwareId, string inf, uint flags, out bool reboot);
    [DllImport("cfgmgr32.dll")]
    static extern uint CM_Get_DevNode_Status(out uint status, out uint problem, uint instance, uint flags);

    static DevInfo NewInfo() {
      DevInfo info = new DevInfo();
      info.Size = Marshal.SizeOf(typeof(DevInfo));
      return info;
    }

    static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }

    public static void Create(string hardwareId, string description) {
      Guid cls = DisplayClass;
      IntPtr set = SetupDiCreateDeviceInfoList(ref cls, IntPtr.Zero);
      if (set == Invalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      try {
        DevInfo info = NewInfo();
        Check(SetupDiCreateDeviceInfoW(set, "Display", ref cls, description, IntPtr.Zero, 1 /* DICD_GENERATE_ID */, ref info));
        byte[] ids = Encoding.Unicode.GetBytes(hardwareId + "\0\0");
        Check(SetupDiSetDeviceRegistryPropertyW(set, ref info, 1 /* SPDRP_HARDWAREID */, ids, (uint)ids.Length));
        Check(SetupDiCallClassInstaller(0x19 /* DIF_REGISTERDEVICE */, set, ref info));
      } finally { SetupDiDestroyDeviceInfoList(set); }
    }

    // Returns whether a restart is needed.
    public static bool InstallDriver(string hardwareId, string inf) {
      bool reboot;
      Check(UpdateDriverForPlugAndPlayDevicesW(IntPtr.Zero, hardwareId, inf, 5 /* FORCE | NONINTERACTIVE */, out reboot));
      return reboot;
    }

    delegate void Visit(IntPtr set, ref DevInfo info, string id);

    static void Each(string enumerator, string hardwareId, Visit visit) {
      IntPtr set = SetupDiGetClassDevsW(IntPtr.Zero, enumerator, IntPtr.Zero, 4 /* DIGCF_ALLCLASSES */);
      if (set == Invalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      try {
        DevInfo info = NewInfo();
        for (uint i = 0; SetupDiEnumDeviceInfo(set, i, ref info); i++) {
          uint type, needed;
          byte[] value = new byte[4096];
          if (!SetupDiGetDeviceRegistryPropertyW(set, ref info, 1, out type, value, (uint)value.Length, out needed)) continue;
          string[] ids = Encoding.Unicode.GetString(value, 0, (int)needed).Split('\0');
          if (!Array.Exists(ids, delegate(string s) { return s.Equals(hardwareId, StringComparison.OrdinalIgnoreCase); })) continue;
          StringBuilder id = new StringBuilder(512);
          Check(SetupDiGetDeviceInstanceIdW(set, ref info, id, (uint)id.Capacity, out needed));
          visit(set, ref info, id.ToString());
        }
      } finally { SetupDiDestroyDeviceInfoList(set); }
    }

    public static string[] Find(string enumerator, string hardwareId) {
      List<string> found = new List<string>();
      Each(enumerator, hardwareId, delegate(IntPtr set, ref DevInfo info, string id) { found.Add(id); });
      return found.ToArray();
    }

    // Returns whether a restart is needed.
    public static bool Remove(string enumerator, string hardwareId) {
      bool any = false;
      Each(enumerator, hardwareId, delegate(IntPtr set, ref DevInfo info, string id) {
        bool reboot;
        Check(DiUninstallDevice(IntPtr.Zero, set, ref info, 0, out reboot));
        any |= reboot;
      });
      return any;
    }

    // -1 when started, otherwise the problem code Device Manager shows (0 while still starting).
    public static int Problem(string enumerator, string hardwareId) {
      int result = 45; // CM_PROB_PHANTOM: not there
      Each(enumerator, hardwareId, delegate(IntPtr set, ref DevInfo info, string id) {
        uint status, problem;
        if (CM_Get_DevNode_Status(out status, out problem, info.Instance, 0) != 0) return;
        result = (status & 8 /* DN_STARTED */) != 0 && problem == 0 ? -1 : (int)problem;
      });
      return result;
    }
  }
}
'@
}

function Get-InstalledPackages {
  Get-ChildItem (Join-Path $env:SystemRoot 'INF') -Filter 'oem*.inf' |
    Where-Object { Select-String -LiteralPath $_.FullName -Pattern '^\s*CatalogFile\s*=\s*XrraDisplay\.cat' -Quiet }
}

function Get-DriverCertificates {
  Get-ChildItem Cert:\LocalMachine\Root, Cert:\LocalMachine\TrustedPublisher, Cert:\LocalMachine\My |
    Where-Object { $_.Subject -eq $CertificateSubject }
}

# Removes everything an installation leaves behind except the firewall rules. Returns whether a restart is needed.
function Remove-Driver {
  $reboot = $false
  Import-DeviceApi
  if ([XrraDisplay.Devices]::Find('ROOT', $HardwareId).Count -gt 0) {
    $reboot = [XrraDisplay.Devices]::Remove('ROOT', $HardwareId)
    Write-Log 'Removed the virtual graphics card'
  }
  [void] [XrraDisplay.Devices]::Remove('DISPLAY', $MonitorHardwareId)

  foreach ($package in @(Get-InstalledPackages)) {
    $output = & "$env:SystemRoot\System32\pnputil.exe" /delete-driver $package.Name /uninstall /force 2>&1
    $result = $LASTEXITCODE
    if ($result -eq 3010) { $reboot = $true }
    elseif ($result -ne 0) {
      Write-Log ($output -join ' ')
      throw [SetupError]::new($ExitDriver, "Windows could not delete the driver package $($package.Name) (code $result).")
    }
    Write-Log "Deleted driver package $($package.Name)"
  }

  foreach ($certificate in @(Get-DriverCertificates)) {
    Remove-Item -LiteralPath $certificate.PSPath -Force
    Write-Log "Removed certificate $($certificate.Thumbprint) from $(Split-Path $certificate.PSParentPath -Leaf)"
  }
  $reboot
}
