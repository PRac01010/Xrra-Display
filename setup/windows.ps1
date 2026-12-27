# SPDX-License-Identifier: MIT
# Makes Xrra Display on this PC and installs it. "Set up on Windows.cmd" starts it.
# Written for Windows PowerShell 5.1, which every Windows 10 and 11 has. Plain ASCII, because it misreads anything else.

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
# Some rules for programs let PowerShell run an unknown script, but with most of its commands cut off.
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
  Write-Host 'That did not work. This PC only runs programs that Microsoft or your company knows, and this one is made on your own PC.'
  Write-Host 'If a company manages this PC, ask its technicians. If not, look in Windows Security, under App & browser control,'
  Write-Host 'whether Smart App Control is on. If you turn it off, Windows may not let you turn it on again later.'
  exit 1
}
# Started from PowerShell 7, this would find its modules, which Windows PowerShell cannot load.
$env:PSModulePath = Join-Path $PSHOME 'Modules'
# Without this, older copies of Windows 10 may offer nodejs.org only connections it refuses.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$NodeSite = 'https://nodejs.org/dist'
$Make = Join-Path $PSScriptRoot 'make.mjs'
# Our own monitor driver. Only there if someone built it with Microsoft's tools.
$Driver = Join-Path $PSScriptRoot '..\apps\desktop\native\windows\dist'
# Not in the unpacked folder: that is often inside OneDrive, which locks files while it copies them.
$Work = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'XrraDisplaySetup'
$Log = Join-Path $Work 'setup.log'

function Write-Log([string] $Text) { Add-Content -LiteralPath $Log -Value $Text -Encoding UTF8 }

function Say([string] $Text) {
  Write-Host $Text
  Write-Log $Text
}

function Get-System {
  $policy = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -ErrorAction SilentlyContinue
  $state = if ($policy) { $policy.PSObject.Properties['VerifiedAndReputablePolicyState'] }
  @{
    Build = [Environment]::OSVersion.Version.Build
    Processor = [Environment]::GetEnvironmentVariable('PROCESSOR_ARCHITECTURE', 'Machine')
    Free = (New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($Work))).AvailableFreeSpace
    SmartAppControl = [bool] ($state -and $state.Value -eq 1)
  }
}

# Returns the processor's name in Node.js, or says why this PC will not do.
function Get-Arch([hashtable] $System) {
  if ($System.Build -lt 18362) {
    throw 'Xrra Display needs Windows 10 version 1903 or newer. Install the updates Windows offers, then run this again.'
  }
  $arch = @{ AMD64 = 'x64'; ARM64 = 'arm64' }[$System.Processor]
  if (-not $arch) { throw 'Xrra Display needs a 64-bit Windows.' }
  if ($System.SmartAppControl) {
    throw ('Smart App Control is on. It blocks every program Microsoft does not know, and this one is made on your own PC. ' +
      'You can turn it off in Windows Security, under App & browser control. Windows may not let you turn it on again later.')
  }
  if ($System.Free -lt 3GB) { throw 'The disk is too full. Free 3 GB, then run this again.' }
  $arch
}

# Without our own driver, only Parsec's adds monitors. Its limits are also in windows-parsec.ts, which offers it.
function Show-Limit([string] $Arch, [int] $Build) {
  if (Test-Path -LiteralPath (Join-Path $Driver $Arch)) { return }
  if ($Arch -ne 'x64') { Say 'This PC has an ARM processor, for which there is no ready-made monitor driver.' }
  elseif ($Build -lt 19044) {
    Say 'Adding monitors needs Windows 10 version 21H2 or newer. Install the updates Windows offers to get it.'
  }
  else { return }
  Say 'Your devices will only show a copy of a screen here. If that is not enough for you, close this window.'
  Say ''
}

# Whether this Node.js is new enough, fits the processor and came with npm.
function Test-Node([string] $Node, [string] $Arch) {
  if (-not (Test-Path -LiteralPath $Node -PathType Leaf)) { return $false }
  # Here only: with 'Stop', Windows PowerShell gives up as soon as a program writes to its error output.
  $ErrorActionPreference = 'Continue'
  try { [void] (& $Node $Make --check $Arch 2>$null) } catch { return $false }
  $LASTEXITCODE -eq 0
}

function Get-File([string] $Url, [string] $Path) {
  # Not Invoke-WebRequest, whose progress bar makes downloads many times slower.
  $client = New-Object Net.WebClient
  try { $client.DownloadFile($Url, $Path) }
  catch {
    Write-Log $_.Exception.GetBaseException().Message
    throw 'The download from nodejs.org did not get through. Check the internet connection, then run this again.'
  }
  finally { $client.Dispose() }
}

function Install-Node([string] $Arch) {
  $list = Join-Path $Work 'SHASUMS256.txt'
  Get-File "$NodeSite/latest-v24.x/SHASUMS256.txt" $list
  $line = [regex]::Match([IO.File]::ReadAllText($list), "(?m)^([0-9a-f]{64})  (node-(v24\.\d+\.\d+)-win-$Arch)\.zip\r?$")
  if (-not $line.Success) { throw 'nodejs.org did not say which file belongs to this PC. Try again tomorrow.' }
  $hash, $name, $version = $line.Groups[1].Value, $line.Groups[2].Value, $line.Groups[3].Value

  $zip = Join-Path $Work 'node.zip'
  $folder = Join-Path $Work 'node'
  if (Test-Path -LiteralPath $folder) { Remove-Item -LiteralPath $folder -Recurse -Force }
  try {
    Get-File "$NodeSite/$version/$name.zip" $zip
    if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $hash) {
      throw 'The file from nodejs.org arrived damaged and was deleted. Run this again.'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $folder)
  }
  finally { if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force } }
  $node = Join-Path (Join-Path $folder $name) 'node.exe'
  if (-not (Test-Node $node $Arch)) { throw 'Node.js does not start on this PC. An antivirus program may have blocked it.' }
  # Written last, so that an interrupted setup is not taken for a finished one.
  [IO.File]::WriteAllText((Join-Path $folder 'ready.txt'), $node)
  $node
}

function Get-Node([string] $Arch) {
  foreach ($command in Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue) {
    if (Test-Node $command.Source $Arch) {
      Say 'Node.js, which builds the app, is already on this PC.'
      return $command.Source
    }
  }
  $ready = Join-Path $Work 'node\ready.txt'
  if (Test-Path -LiteralPath $ready) {
    $node = [IO.File]::ReadAllText($ready)
    if (Test-Node $node $Arch) { return $node }
  }
  Say 'Getting Node.js, which builds the app, from nodejs.org (40 MB). It is kept apart from your other programs.'
  Install-Node $Arch
}

function Start-Installer([string] $Path) {
  $start = New-Object Diagnostics.ProcessStartInfo $Path
  $start.UseShellExecute = $true
  # Not Start-Process -Wait, which also waits for everything the installer starts, such as the app itself.
  $process = [Diagnostics.Process]::Start($start)
  $process.WaitForExit()
  $process.ExitCode
}

function Install-App([string] $Installer) {
  Say ''
  Say 'The installer puts the app on this PC and lets devices on the same network reach it through the Windows firewall.'
  if (Test-Path -LiteralPath (Join-Path $Driver 'install.ps1')) { Say 'It also installs the monitor driver that was built here.' }
  Say 'Windows now asks whether the installer may make changes. Choose Yes.'
  Say 'It says that the publisher is unknown. That is right: the installer was made just now, on this PC.'
  try { $code = Start-Installer $Installer }
  catch {
    $reason = $_.Exception.GetBaseException()
    if ($reason -is [ComponentModel.Win32Exception] -and $reason.NativeErrorCode -eq 1223) {
      throw 'Windows did not get your permission, so nothing was installed. Run this again and choose Yes.'
    }
    throw
  }
  if ($code -ne 0) { throw "The installer stopped early (code $code). Close Xrra Display if it is open, then run this again." }
}

# Leaves the exit code in $Result. Returning it would catch what Node.js prints, instead of showing it at once.
function Invoke-Setup {
  $script:Result = 1
  [void] [IO.Directory]::CreateDirectory($Work)
  # Held until this window closes.
  try { $script:Running = [IO.File]::Open((Join-Path $Work 'running'), 'OpenOrCreate', 'ReadWrite', 'None') }
  catch { Write-Host 'The setup is already running in another window.'; return }
  Set-Content -LiteralPath $Log -Value "Setup of Xrra Display, $(Get-Date -Format s)" -Encoding UTF8
  try {
    Say 'This makes Xrra Display on your PC and installs it. Leave this window open.'
    Say 'It downloads about 350 MB and takes 5 to 15 minutes. At the end, Windows asks for your permission once.'
    Say ''
    $system = Get-System
    Write-Log "Windows build $($system.Build), $($system.Processor), $([int] ($system.Free / 1GB)) GB free, in $PSScriptRoot"
    $arch = Get-Arch $system
    Show-Limit $arch $system.Build
    # Settings of other tools on this PC that would change how Node.js runs.
    $env:NODE_OPTIONS = $null
    $node = Get-Node $arch
    & $node $Make $Work $Log
    # It has said what went wrong.
    if ($LASTEXITCODE -ne 0) { return }
    Install-App (Join-Path $Work 'xrra-display-setup.exe')
  }
  catch {
    Write-Log "$($_.Exception)`n$($_.ScriptStackTrace)"
    Say ''
    Say "That did not work. $($_.Exception.Message)"
    Say "The details are in $Log"
    return
  }
  Say ''
  Say 'Done. Xrra Display is installed and opens now. Later you find it in the Start menu.'
  Say 'If it offers to set up a monitor driver, let it. Then scan the code with your device.'
  $script:Result = 0
}

# Loading the file without running it is for the tests.
if ($MyInvocation.InvocationName -ne '.') {
  Invoke-Setup
  exit $Result
}
