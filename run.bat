@echo off
chcp 65001 >nul
title Wexora - Run (dev)
setlocal enabledelayedexpansion

rem ============================================================
rem  Wexora one-click run (development mode)
rem
rem  What it does: check env -> install deps if missing -> start
rem  backend + vite + Electron shell.
rem
rem  Usage: double-click this file, or run  run.bat  in this folder.
rem  Stop:  close the window or press Ctrl+C.
rem
rem  NOTE: keep this file ASCII-only. cmd.exe reads .bat in the OEM
rem  codepage; UTF-8 Chinese text gets mangled and breaks parsing.
rem ============================================================

cd /d "%~dp0"

echo.
echo ==== Wexora - Run (dev) ====
echo.

rem ---------- 1. prerequisites ----------
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] node not found. Install Node.js 18+ and make sure it is on PATH:
  echo         https://nodejs.org
  echo.
  pause
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo [ERROR] npm not found. It ships with Node.js; check your install or PATH.
  echo.
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -v') do set "NODE_VER=%%v"
echo [env] node %NODE_VER%

rem ---------- 2. dependencies ----------
if not exist "node_modules" (
  echo [deps] node_modules missing - installing, slow on first run...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed. Check your network or the npm registry in .npmrc.
    echo.
    pause
    exit /b 1
  )
) else (
  echo [deps] node_modules present - skipping install
)

if not exist "node_modules\electron" (
  echo [deps] electron missing - installing...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    echo.
    pause
    exit /b 1
  )
)

rem ---------- 3. start ----------
echo.
echo [start] Launching Wexora (vite + Electron shell + backend)...
echo         First start compiles; the window may take 10-20s to appear.
echo         Close the window or press Ctrl+C to stop.
echo.

call npm run dev

if errorlevel 1 (
  echo.
  echo [ERROR] Failed to start, exit code %errorlevel%.
  echo         Common causes: port already in use, missing deps, backend compile error.
  echo.
  pause
  exit /b 1
)

endlocal
exit /b 0
