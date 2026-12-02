@echo off
rem Starts the backend, the tunnel and the Telegram bot. See cold_and_dark.ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0cold_and_dark.ps1" %*
pause
