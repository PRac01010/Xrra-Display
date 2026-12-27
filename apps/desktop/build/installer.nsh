; The installer already has administrator rights, so the firewall rules and the monitor driver go in with it.
; Failure is not fatal: devices can still show a copy of a display, and the app offers to set the driver up itself.

!macro xrraRun command
  nsExec::ExecToLog '${command}'
  Pop $0
  DetailPrint "Result: $0"
!macroend

!macro xrraForgetFirewall
  ; Also the blocking rules Windows adds when its own question is dismissed. Those would win over ours.
  !insertmacro xrraRun '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name=all dir=in program="$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
!macroend

!macro xrraAllow protocol
  ; On every kind of network, because Windows 11 calls most home networks public, but only from the same network.
  !insertmacro xrraRun '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="Xrra Display (${protocol})" dir=in action=allow program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" protocol=${protocol} profile=any remoteip=localsubnet'
!macroend

!macro xrraSetup script arguments
  ${If} ${FileExists} "$INSTDIR\resources\windows\${script}"
    ; Without this a 32-bit installer would get the 32-bit PowerShell, which cannot install drivers.
    ${DisableX64FSRedirection}
    !insertmacro xrraRun '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\windows\${script}" ${arguments}'
    ${EnableX64FSRedirection}
  ${EndIf}
!macroend

!macro customInstall
  DetailPrint "Letting devices on this network connect"
  !insertmacro xrraForgetFirewall
  !insertmacro xrraAllow TCP
  !insertmacro xrraAllow UDP
  DetailPrint "Setting up the monitor driver"
  !insertmacro xrraSetup install.ps1 '-AppExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    DetailPrint "Removing the monitor driver"
    !insertmacro xrraSetup uninstall.ps1 ''
    !insertmacro xrraForgetFirewall
  ${EndIf}
!macroend
