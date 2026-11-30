@echo off
rem Stops what Dark and Cold started.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0dark-and-cold.ps1" -Stop %*
pause
