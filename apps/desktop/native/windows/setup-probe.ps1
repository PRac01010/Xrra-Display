# SPDX-License-Identifier: MIT
# Checks what install.ps1 or uninstall.ps1 left behind: setup-probe.ps1 -Expect Installed|Firewall|Clean [-AppExe path]
param(
  [Parameter(Mandatory)] [ValidateSet('Installed', 'Firewall', 'Clean')] [string] $Expect,
  [string] $AppExe
)
. (Join-Path $PSScriptRoot 'dist\common.ps1')
Import-DeviceApi

$script:failed = 0
function Check([string] $What, [bool] $Pass, $Detail) {
  if (-not $Pass) { $script:failed++ }
  "$(if ($Pass) { 'ok  ' } else { 'FAIL' }) $What  $Detail"
}

# Asking an empty list for a property is an error in strict mode.
function Join-Names($Items) { ($Items | ForEach-Object { $_.Name }) -join ' ' }

$installed = $Expect -eq 'Installed'
$allowed = $AppExe -and $Expect -ne 'Clean'

$devices = @([XrraDisplay.Devices]::Find('ROOT', $HardwareId))
Check 'device nodes' ($devices.Count -eq [int] $installed) "$devices"
if ($installed) { Check 'device started' ([XrraDisplay.Devices]::Problem('ROOT', $HardwareId) -eq -1) }

$packages = @(Get-InstalledPackages)
Check 'driver packages' ($packages.Count -eq [int] $installed) (Join-Names $packages)
$stored = @(Get-ChildItem "$env:SystemRoot\System32\DriverStore\FileRepository" -Filter 'xrradisplay.inf_*')
Check 'driver store folders' ($stored.Count -eq [int] $installed) (Join-Names $stored)

$stores = @(Get-DriverCertificates | ForEach-Object { Split-Path $_.PSParentPath -Leaf } | Sort-Object)
Check 'certificate stores' (($stores -join ' ') -eq $(if ($installed) { 'Root TrustedPublisher' } else { '' })) ($stores -join ' ')
if ($installed) {
  $certificate = Get-DriverCertificates | Select-Object -First 1
  Check 'certificate has no private key' (-not $certificate.HasPrivateKey) $certificate.Thumbprint
  $usage = $certificate.Extensions | Where-Object { $_ -is [Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension] }
  Check 'certificate only for signing code' (($usage.EnhancedKeyUsages.Value -join ' ') -eq '1.3.6.1.5.5.7.3.3')
  $constraints = $certificate.Extensions | Where-Object { $_ -is [Security.Cryptography.X509Certificates.X509BasicConstraintsExtension] }
  Check 'certificate cannot issue others' ($constraints -and -not $constraints.CertificateAuthority)
  $signature = Get-AuthenticodeSignature (Join-Path $stored[0].FullName 'XrraDisplay.cat')
  Check 'stored catalog is signed by it' ($signature.Status -eq 'Valid' -and $signature.SignerCertificate.Thumbprint -eq $certificate.Thumbprint) $signature.Status
  $dll = Get-AuthenticodeSignature (Join-Path $stored[0].FullName 'XrraDisplay.dll')
  Check 'stored driver is covered by the catalog' ($dll.Status -eq 'Valid' -and $dll.SignatureType -eq 'Catalog') "$($dll.Status) $($dll.SignatureType)"
}
$keys = @(Get-ChildItem "$env:ProgramData\Microsoft\Crypto\Keys" -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.CreationTime -gt (Get-Date).AddHours(-2) })
Check 'no signing key on disk' ($keys.Count -eq 0) (Join-Names $keys)
$left = @(Get-ChildItem "$env:SystemRoot\Temp" -Filter 'XrraDisplay-*' -ErrorAction SilentlyContinue)
Check 'no temporary files' ($left.Count -eq 0) (Join-Names $left)

$rules = @(Get-NetFirewallRule -Group $FirewallGroup -ErrorAction SilentlyContinue)
Check 'firewall rules' ($rules.Count -eq $(if ($allowed) { 2 } else { 0 })) (($rules | ForEach-Object { $_.DisplayName }) -join ', ')
if ($allowed) {
  $programs = @($rules | Get-NetFirewallApplicationFilter | Select-Object -ExpandProperty Program -Unique)
  Check 'firewall rules name the app' ($programs.Count -eq 1 -and $programs[0] -eq $AppExe) "$programs"
}

"$script:failed failed"
exit [int] ($script:failed -gt 0)
