@echo off
setlocal
cd /d "%~dp0..\..\app"
title Orrery - launch
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js not found in PATH. Install Node 22+ and retry.
  echo.
  pause
  exit /b 1
)
if not exist "data" mkdir "data"
node "bin\launch.js" %*
if errorlevel 1 (
  echo.
  echo   Failed to start Orrery. See data\logs\ for details.
  echo.
  pause
)
endlocal
