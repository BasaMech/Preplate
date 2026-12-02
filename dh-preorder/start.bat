@echo off
REM Launch the DH pre-order app on Windows. Double-click this file.
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed. Get the LTS version from https://nodejs.org
  echo Install it, then double-click this file again.
  echo.
  pause
  exit /b 1
)

echo Starting the DH pre-order server in a new window...
echo Close that window (or press Ctrl+C in it) to stop the app.
start "DH pre-order server" cmd /k node server.js

echo Waiting for the model to train...
timeout /t 8 /nobreak >nul
start "" http://localhost:8080
exit /b 0
