@echo off
where.exe pwsh.exe >nul 2>&1
if errorlevel 1 (
  powershell.exe -NoProfile -File "%~dp0start.ps1" %*
) else (
  pwsh.exe -NoProfile -File "%~dp0start.ps1" %*
)
if errorlevel 1 (
  pause
  exit /b 1
)
