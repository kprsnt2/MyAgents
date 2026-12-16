@echo off
rem Starts the MyAgents hub and opens it in your browser (http://127.0.0.1:8790).
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install it from https://nodejs.org and try again.
  pause
  exit /b 1
)
title MyAgents hub
node hub\server.mjs %*
echo.
echo The hub has stopped.
pause
