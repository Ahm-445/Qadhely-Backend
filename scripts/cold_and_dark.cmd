@echo off
rem Starts the backend, the tunnel and the Telegram bot. See cold_and_dark.ps1.
rem   -NoBot          backend + tunnel, without the bot
rem   -BackendOnly     backend only
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0cold_and_dark.ps1" %*
pause
