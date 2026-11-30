@echo off
rem Starts the backend, the tunnel and the Telegram bot. See dark-and-cold.ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0dark-and-cold.ps1" %*
pause
