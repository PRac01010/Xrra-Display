# SPDX-License-Identifier: MIT
<#
.SYNOPSIS
  Removes the virtual monitor driver, its certificate and the firewall rules. Run elevated. Safe to run again.
.NOTES
  Exit codes: 0 done, 3010 done but Windows must restart, 1 unexpected error, 2 not elevated,
  5 Windows could not delete the driver. Log: C:\Windows\Logs\XrraDisplay.log.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot 'common.ps1')

Invoke-Setup 'Uninstall' {
  $reboot = Remove-Driver
  Get-NetFirewallRule -Group $FirewallGroup -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  if ($reboot) { $ExitReboot } else { $ExitOk }
}
