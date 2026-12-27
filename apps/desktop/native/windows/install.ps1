# SPDX-License-Identifier: MIT
<#
.SYNOPSIS
  Installs the virtual monitor driver. Run elevated. Safe to run again: does nothing if this version works already.
.PARAMETER AppExe
  Full path of the app. Lets devices on the local network reach it through Windows Firewall.
.PARAMETER FirewallOnly
  Does only that, and leaves the driver and the certificates alone.
.NOTES
  Exit codes: 0 done, 3010 done but Windows must restart, 1 unexpected error, 2 not elevated, 3 files missing,
  4 could not sign, 5 Windows refused the driver, 6 the device did not start, 7 Windows too old.
  Log: C:\Windows\Logs\XrraDisplay.log; after a failure its last line says why.
#>
[CmdletBinding()]
param([string] $AppExe, [switch] $FirewallOnly)

. (Join-Path $PSScriptRoot 'common.ps1')

function Get-Package {
  $build = [Environment]::OSVersion.Version.Build
  if ($build -lt 18362) { throw [SetupError]::new($ExitUnsupported, "Windows 10 version 1903 or newer is needed; this is build $build.") }
  $machine = [Environment]::GetEnvironmentVariable('PROCESSOR_ARCHITECTURE', 'Machine')
  $folder = @{ AMD64 = 'x64'; ARM64 = 'arm64' }[$machine]
  if (-not $folder) { throw [SetupError]::new($ExitUnsupported, "There is no driver for $machine processors.") }
  $package = Join-Path $PSScriptRoot $folder
  foreach ($file in 'XrraDisplay.inf', 'XrraDisplay.dll', 'XrraDisplay.cat') {
    if (-not (Test-Path -LiteralPath (Join-Path $package $file))) {
      throw [SetupError]::new($ExitFilesMissing, "$folder\$file is missing. Please install Xrra Display again.")
    }
  }
  $package
}

function Test-Installed([string] $Package) {
  if ([XrraDisplay.Devices]::Problem('ROOT', $HardwareId) -ne -1) { return $false }
  $installed = @(Get-InstalledPackages)
  if ($installed.Count -ne 1) { return $false }
  (Get-FileHash -LiteralPath $installed[0].FullName).Hash -eq (Get-FileHash -LiteralPath (Join-Path $Package 'XrraDisplay.inf')).Hash
}

# The files may come from a folder the user can write to. From here on nobody but administrators can change them.
function Copy-ToPrivateFolder([string] $Package) {
  $security = New-Object Security.AccessControl.DirectorySecurity
  $security.SetSecurityDescriptorSddlForm('O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
  $folder = Join-Path $env:SystemRoot "Temp\XrraDisplay-$([Guid]::NewGuid())"
  [void] [IO.Directory]::CreateDirectory($folder, $security)
  Copy-Item -Path (Join-Path $Package 'XrraDisplay.*') -Destination $folder
  $folder
}

# Signs the catalog with a certificate made for this one signature. Its private key exists only inside this
# function and can never be exported, so trusting the certificate trusts this one catalog and nothing else.
function Add-Signature([string] $Catalog) {
  $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject $CertificateSubject `
    -CertStoreLocation Cert:\LocalMachine\My -Provider 'Microsoft Software Key Storage Provider' `
    -KeyExportPolicy NonExportable -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 `
    -TextExtension '2.5.29.19={critical}{text}ca=false' -NotAfter (Get-Date).AddYears(30)
  $key = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($certificate)
  $keyFile = Join-Path $env:ProgramData "Microsoft\Crypto\Keys\$($key.Key.UniqueName)"
  if (-not (Test-Path -LiteralPath $keyFile)) { Write-Log "Note: the private key is not where it was expected ($keyFile)" }
  try {
    $public = New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList (, $certificate.RawData)
    foreach ($name in 'Root', 'TrustedPublisher') {
      $store = New-Object Security.Cryptography.X509Certificates.X509Store -ArgumentList $name, 'LocalMachine'
      $store.Open('ReadWrite')
      try { $store.Add($public) } finally { $store.Close() }
    }
    $signature = Set-AuthenticodeSignature -LiteralPath $Catalog -Certificate $certificate -HashAlgorithm SHA256
    if ($signature.Status -ne 'Valid') { throw "The catalog signature is $($signature.Status): $($signature.StatusMessage)" }
  }
  finally {
    $key.Dispose()
    Remove-Item -LiteralPath "Cert:\LocalMachine\My\$($certificate.Thumbprint)" -DeleteKey -Force
  }
  if (Test-Path -LiteralPath $keyFile) { throw 'The private key could not be deleted.' }
  if ((Get-AuthenticodeSignature -LiteralPath $Catalog).Status -ne 'Valid') { throw 'The signature did not survive deleting the key.' }
  Write-Log "Signed with certificate $($certificate.Thumbprint); its private key is deleted"
}

function Wait-Device {
  $deadline = (Get-Date).AddSeconds(30)
  do {
    $problem = [XrraDisplay.Devices]::Problem('ROOT', $HardwareId)
    if ($problem -eq -1) { return }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  $message = "Windows did not start the virtual graphics card (code $problem)."
  $policy = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -ErrorAction SilentlyContinue
  if ($policy -and $policy.PSObject.Properties['VerifiedAndReputablePolicyState'] -and $policy.VerifiedAndReputablePolicyState -eq 1) {
    $message += ' Smart App Control is on and blocks drivers that are not signed by a known company.'
  }
  throw [SetupError]::new($ExitDevice, $message)
}

function Write-SetupLogTail {
  $log = Join-Path $env:SystemRoot 'INF\setupapi.dev.log'
  if (Test-Path $log) { Get-Content $log -Tail 60 | ForEach-Object { Write-Log "  setupapi: $_" } }
}

function Set-FirewallRules([string] $Program) {
  if (-not (Test-Path -LiteralPath $Program -PathType Leaf)) { throw [SetupError]::new($ExitFilesMissing, "$Program does not exist.") }
  $Program = (Resolve-Path -LiteralPath $Program).ProviderPath
  Get-NetFirewallRule -Group $FirewallGroup -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  # Dismissing the question Windows asks on first use leaves blocking rules, and those win over ours.
  Get-NetFirewallApplicationFilter -Program $Program -ErrorAction SilentlyContinue |
    Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' } | Remove-NetFirewallRule
  foreach ($protocol in 'TCP', 'UDP') {
    # On every kind of network, because Windows 11 calls most home networks public, but only from the same network.
    [void] (New-NetFirewallRule -DisplayName "Xrra Display ($protocol)" -Group $FirewallGroup -Direction Inbound `
        -Action Allow -Program $Program -Protocol $protocol -Profile Any -RemoteAddress LocalSubnet)
  }
  Write-Log "Firewall: devices on the local network may connect to $Program"
}

if ($FirewallOnly) {
  Invoke-Setup 'Firewall' {
    Set-FirewallRules $AppExe
    $ExitOk
  }
}

Invoke-Setup 'Install' {
  # First, because devices can still show a copy of a display when the driver cannot be installed.
  $firewall = $null
  if ($AppExe) {
    try { Set-FirewallRules $AppExe }
    catch { $firewall = $_; Write-Log "The firewall rules could not be added: $($_.Exception.Message)" }
  }
  $package = Get-Package
  Import-DeviceApi
  $reboot = $false
  if (Test-Installed $package) {
    Write-Log 'This version is already installed and running'
  }
  else {
    $reboot = Remove-Driver
    $folder = Copy-ToPrivateFolder $package
    try {
      try { Add-Signature (Join-Path $folder 'XrraDisplay.cat') }
      catch { throw [SetupError]::new($ExitSigning, "The driver could not be signed on this PC. $($_.Exception.Message)") }
      [XrraDisplay.Devices]::Create($HardwareId, 'Xrra Display virtual monitors')
      try { $restart = [XrraDisplay.Devices]::InstallDriver($HardwareId, (Join-Path $folder 'XrraDisplay.inf')) }
      catch { throw [SetupError]::new($ExitDriver, "Windows refused the driver. $($_.Exception.InnerException.Message)") }
      if ($restart) { $reboot = $true }
      if (-not $reboot) { Wait-Device }
      Write-Log "Installed $((Get-InstalledPackages | Select-Object -First 1).Name)"
    }
    catch {
      Write-SetupLogTail
      try { [void] (Remove-Driver) } catch { Write-Log "Cleaning up failed too: $($_.Exception.Message)" }
      throw
    }
    finally { Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($firewall) { throw $firewall }
  if ($reboot) { $ExitReboot } else { $ExitOk }
}
