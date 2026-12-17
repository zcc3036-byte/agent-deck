@echo off
rem Agent Deck launcher: starts the local panel server and opens the browser when ready.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [Agent Deck] Node.js not found. Please install Node.js 20 or newer first.
  pause
  exit /b 1
)
start "" /b node scripts\open-when-ready.mjs
node server.js
if errorlevel 1 pause
