@echo off
setlocal
cd /d "%~dp0"
title Arduino Telemetry Dashboard

rem --- find Python ---
set "PY="
where py >nul 2>nul && set "PY=py -3"
if not defined PY where python >nul 2>nul && set "PY=python"
if not defined PY (
  echo Python 3.9+ was not found. Install it from https://www.python.org/downloads/ ^(tick "Add python.exe to PATH"^).
  pause & exit /b 1
)

rem --- first run: virtual environment + dependencies ---
if not exist ".venv\Scripts\python.exe" (
  echo Creating virtual environment...
  %PY% -m venv .venv
  if errorlevel 1 goto :fail
)
set "VPY=.venv\Scripts\python.exe"
if not exist ".venv\deps_ok.txt" (
  echo Installing dependencies ^(needs internet, first run only^)...
  "%VPY%" -m pip install --disable-pip-version-check -r backend\requirements.txt
  if errorlevel 1 goto :fail
  echo ok> ".venv\deps_ok.txt"
)

rem --- first run: download Chart.js / Leaflet into frontend\vendor ---
"%VPY%" backend\fetch_vendor.py

rem --- start server (opens the browser, auto-detects and connects to the board) ---
"%VPY%" backend\app.py
pause
exit /b 0

:fail
echo.
echo Setup failed - see the messages above.
pause
exit /b 1
