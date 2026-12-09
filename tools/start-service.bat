@echo off
rem 115 hub launcher: start the watchdog; the watchdog starts/keeps node alive (ascii only)
cd /d "%~dp0.."
set NO_OPEN=1
start "" /min powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0watchdog.ps1"
exit /b 0
