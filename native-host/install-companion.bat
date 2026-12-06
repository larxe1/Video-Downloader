@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-companion.ps1" %*
set "EXITCODE=%ERRORLEVEL%"
echo %CMDCMDLINE% | find /i "/c" >nul
if not errorlevel 1 (
  echo.
  pause
)
exit /b %EXITCODE%
