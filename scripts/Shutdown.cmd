@echo off
rem Stops what Cold and Dark started.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0cold_and_dark.ps1" -Stop %*
pause
