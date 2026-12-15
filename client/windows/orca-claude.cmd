@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0orca-claude.ps1" %*
exit /b %ERRORLEVEL%
