@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-GTAM.ps1" -CheckOnly
pause
