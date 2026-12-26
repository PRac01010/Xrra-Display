@echo off
rem Starts setup\windows.ps1 with the PowerShell that every Windows 10 and 11 has.
title Set up Xrra Display
if not exist "%~dp0setup\windows.ps1" goto packed
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\windows.ps1"
echo.
pause
exit /b
:packed
echo The ZIP file has to be unpacked first. Right-click it and choose "Extract All".
echo Then start "Set up on Windows" from the new folder.
echo.
pause
