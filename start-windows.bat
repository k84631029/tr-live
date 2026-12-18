@echo off
chcp 65001 >nul
title TR LIVE
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Download it from https://nodejs.org  ^(LTS^)
  pause
  exit /b 1
)
if not exist "bin\mediamtx.exe" call npm run setup
if not exist ".env" call npm run setup
call npm start
pause
