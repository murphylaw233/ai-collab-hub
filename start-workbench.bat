@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launch-workbench.ps1" %*
exit /b %errorlevel%
