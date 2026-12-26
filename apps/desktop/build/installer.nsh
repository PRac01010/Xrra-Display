; The installer already has administrator rights, so the monitor driver and the firewall rule go in with it.
; Failure is not fatal: the app then offers to set the driver up itself.

!macro xrraSetup script arguments
  ${If} ${FileExists} "$INSTDIR\resources\windows\${script}"
    ; Without this a 32-bit installer would get the 32-bit PowerShell, which cannot install drivers.
    ${DisableX64FSRedirection}
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\windows\${script}" ${arguments}'
    Pop $0
    ${EnableX64FSRedirection}
    DetailPrint "${script}: $0"
  ${EndIf}
!macroend

!macro customInstall
  DetailPrint "Setting up the monitor driver"
  !insertmacro xrraSetup install.ps1 '-AppExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    DetailPrint "Removing the monitor driver"
    !insertmacro xrraSetup uninstall.ps1 ''
  ${EndIf}
!macroend
