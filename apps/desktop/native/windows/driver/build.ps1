# SPDX-License-Identifier: MIT
<#
.SYNOPSIS
  Builds the driver into ..\dist, ready to be shipped with the app.
.DESCRIPTION
  Needs Visual Studio 2022 with the C++ tools (plus the ARM64 ones for -Arch arm64) and the Windows
  Driver Kit 10.0.22621 or newer. The WDK's Visual Studio extension is not needed.
  Without an installed WDK, unpack Microsoft's NuGet package Microsoft.Windows.WDK.x64 (or .arm64)
  and pass its "c" folder as -Wdk. Visual Studio Build Tools with a Windows SDK are then enough.
  The catalog is left unsigned: install.ps1 signs it on the user's PC.
#>
[CmdletBinding()]
param(
  [ValidateSet('x64', 'arm64')] [string[]] $Arch = @('x64'),
  [ValidatePattern('^\d+\.\d+\.\d+\.\d+$')] [string] $Version = '1.0.0.0',
  [string] $Output = (Join-Path $PSScriptRoot '..\dist'),
  [string] $Wdk
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

function Invoke-Tool([string] $Exe, [string[]] $Arguments) {
  & $Exe @Arguments | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "$(Split-Path $Exe -Leaf) failed with exit code $LASTEXITCODE" }
}

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$visualStudio = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $visualStudio) { throw 'Visual Studio with the C++ tools was not found.' }

$kits = if ($Wdk) { (Resolve-Path $Wdk).Path }
else { (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots').KitsRoot10 }
$kitVersion = Get-ChildItem (Join-Path $kits 'Include') -Directory |
  Where-Object { Test-Path (Join-Path $_.FullName 'um\iddcx\1.4\iddcx.h') } |
  Sort-Object { [version] $_.Name } | Select-Object -Last 1 -ExpandProperty Name
if (-not $kitVersion) { throw "The Windows Driver Kit was not found in $kits." }
$include = Join-Path $kits "Include\$kitVersion"
$tools = Join-Path $kits "bin\$kitVersion"
"Windows Driver Kit $kitVersion"

New-Item -ItemType Directory -Force $Output | Out-Null
$Output = (Resolve-Path $Output).Path
foreach ($file in 'common.ps1', 'install.ps1', 'uninstall.ps1') {
  Copy-Item (Join-Path $PSScriptRoot "..\$file") $Output -Force
}

$sources = 'Driver.cpp', 'Monitors.cpp', 'Frames.cpp' | ForEach-Object { Join-Path $PSScriptRoot $_ }
$defines = 'UNICODE', '_UNICODE', '_WIN32_WINNT=0x0A00', 'WINVER=0x0A00', 'NTDDI_VERSION=0x0A000007',
  'UMDF_DRIVER', 'UMDF_USING_NTSTATUS', 'UMDF_VERSION_MAJOR=2', 'UMDF_VERSION_MINOR=25',
  'IDDCX_VERSION_MAJOR=1', 'IDDCX_VERSION_MINOR=4', 'IDDCX_MINIMUM_VERSION_REQUIRED=4' | ForEach-Object { "/D$_" }

foreach ($target in $Arch) {
  $build = Join-Path $PSScriptRoot "build\$target"
  $package = Join-Path $Output $target
  foreach ($folder in $build, $package) {
    if (Test-Path $folder) { Remove-Item $folder -Recurse -Force }
    New-Item -ItemType Directory $folder | Out-Null
  }

  $vcvars = Join-Path $visualStudio 'VC\Auxiliary\Build\vcvarsall.bat'
  $toolset = @{ x64 = 'x64'; arm64 = 'x64_arm64' }[$target]
  # The package brings no SDK, and the newest installed one may have another version.
  $sdk = if ($Wdk) { '' } else { $kitVersion }
  $environment = @{}
  cmd /s /c "`"$vcvars`" $toolset $sdk >nul && set" | ForEach-Object {
    if ($_ -match '^([^=]+)=(.*)$') { $environment[$Matches[1]] = $Matches[2] }
  }
  if (-not $environment.ContainsKey('VCToolsInstallDir')) { throw "The C++ tools for $target are not installed." }
  $saved = @{}
  foreach ($name in 'PATH', 'INCLUDE', 'LIB', 'LIBPATH') {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name)
    [Environment]::SetEnvironmentVariable($name, $environment[$name])
  }
  try {
    Invoke-Tool rc.exe @('/nologo', "/DXRRA_VERSION=$($Version -replace '\.', ',')", "/fo$build\XrraDisplay.res",
      (Join-Path $PSScriptRoot 'XrraDisplay.rc'))
    # The C++ runtime is linked in, so the driver needs no redistributable.
    # Two backslashes after /Fo, because one would escape the quote PowerShell adds when the path has a space.
    # Microsoft's own headers do not pass /W4, so warnings count only in ours: those are included in quotes.
    Invoke-Tool cl.exe (@('/nologo', '/std:c++20', '/W4', '/WX', '/external:anglebrackets', '/external:W0',
        '/O2', '/GL', '/Gy', '/MT', '/EHsc', '/GS', '/sdl', '/guard:cf', '/Zi', '/permissive-', '/Zc:__cplusplus',
        "/Fo$build\\", "/Fd$build\XrraDisplay.pdb",
        "/I$include\um\iddcx\1.4", "/I$(Join-Path $kits 'Include\wdf\umdf\2.25')") + $defines + $sources + @(
        '/link', '/DLL', '/LTCG', '/OPT:REF', '/OPT:ICF', '/DEBUG', '/PDBALTPATH:XrraDisplay.pdb', '/guard:cf',
        '/DYNAMICBASE', '/NXCOMPAT', '/SUBSYSTEM:WINDOWS,10.0', "/OUT:$package\XrraDisplay.dll",
        "/PDB:$build\XrraDisplay.pdb", "/IMPLIB:$build\XrraDisplay.lib", "$build\XrraDisplay.res",
        "/LIBPATH:$(Join-Path $kits "Lib\wdf\umdf\$target\2.25")", "/LIBPATH:$(Join-Path $kits "Lib\$kitVersion\um\$target\iddcx\1.4")",
        'WdfDriverStubUm.lib', 'IddCxStub.lib', 'ntdll.lib', 'OneCoreUAP.lib', 'd3d11.lib', 'dxgi.lib', 'avrt.lib'))
  }
  finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  }

  $infArch = @{ x64 = 'amd64'; arm64 = 'arm64' }[$target]
  $date = (Get-Date).ToUniversalTime().ToString('MM/dd/yyyy', [Globalization.CultureInfo]::InvariantCulture)
  $inf = (Get-Content (Join-Path $PSScriptRoot 'XrraDisplay.inf') -Raw).
    Replace('$ARCH$', $infArch).Replace('$DRIVERVER$', "$date,$Version")
  # install.ps1 compares only the .inf to see whether a driver is new, and two builds can share date and version.
  $inf += "; XrraDisplay.dll $((Get-FileHash "$package\XrraDisplay.dll" -Algorithm SHA256).Hash)`r`n"
  [IO.File]::WriteAllText("$package\XrraDisplay.inf", $inf, [Text.Encoding]::ASCII)

  $systems = @{ x64 = '10_19H1_X64,10_VB_X64,10_CO_X64,ServerFE_X64'; arm64 = '10_19H1_ARM64,10_VB_ARM64,10_CO_ARM64' }[$target]
  # Checks the date in the .inf against UTC, which is what it was written in.
  Invoke-Tool (Join-Path $tools 'x86\Inf2Cat.exe') @("/driver:$package", "/os:$systems")
  $infVerif = Join-Path $kits "Tools\$kitVersion\x64\infverif.exe"
  if (Test-Path $infVerif) { Invoke-Tool $infVerif @('/v', "$package\XrraDisplay.inf") }
}
Get-ChildItem $Output -Recurse -File | Select-Object Length, FullName | Format-Table -AutoSize
