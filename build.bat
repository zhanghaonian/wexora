@echo off
chcp 65001 >nul
title Wexora - Build (exe + installer)
setlocal enabledelayedexpansion

rem ============================================================
rem  Wexora one-click build (exe + NSIS installer)
rem
rem  What it does: build web / server / shell -> make icon -> pack
rem  with electron-builder.
rem
rem  Output: dist\Wexora Setup <version>.exe   (installer)
rem          dist\win-unpacked\Wexora.exe      (portable)
rem
rem  Usage:
rem    double-click              -> full build (with installer)
rem    build.bat --dir           -> unpacked only, no installer (faster)
rem    build.bat --skip-web      -> skip vite, rebuild server + shell only
rem    build.bat --skip-build    -> no compile, use existing artifacts
rem
rem  NOTE: keep this file ASCII-only. cmd.exe reads .bat in the OEM
rem  codepage; UTF-8 Chinese text gets mangled and breaks parsing.
rem ============================================================

cd /d "%~dp0"

echo.
echo ==== Wexora - Build (exe + installer) ====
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

where powershell >nul 2>nul
if errorlevel 1 (
  echo [ERROR] powershell not found. The build script is written in PowerShell.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [deps] node_modules missing - installing, slow on first run...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed. Check your network or the npm registry in .npmrc.
    echo.
    pause
    exit /b 1
  )
)

if not exist "node_modules\electron-builder" (
  echo [ERROR] node_modules\electron-builder not found.
  echo         Run: npm install
  echo.
  pause
  exit /b 1
)

rem ---------- 2. forward flags ----------
set "PS_ARGS="
for %%a in (%*) do (
  if /i "%%a"=="--dir"        set "PS_ARGS=!PS_ARGS! -Dir"
  if /i "%%a"=="--skip-web"   set "PS_ARGS=!PS_ARGS! -SkipWeb"
  if /i "%%a"=="--skip-build" set "PS_ARGS=!PS_ARGS! -SkipBuild"
  if /i "%%a"=="--skip-shell" set "PS_ARGS=!PS_ARGS! -SkipShell"
)

if not "!PS_ARGS!"=="" echo [args]!PS_ARGS!
echo.

rem ---------- 3. build ----------
rem The real pipeline lives in scripts\build-exe.ps1 (prereq checks, build,
rem icon, signing, artifact report). This file only checks the environment
rem and forwards flags, so the two do not drift apart.
powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\build-exe.ps1"!PS_ARGS!
if errorlevel 1 (
  echo.
  echo [ERROR] Build failed, exit code %errorlevel%. See the output above.
  echo         Common causes: dist\win-unpacked is locked - close the running
  echo         Wexora first - Electron download failed, network - missing
  echo         winCodeSign / WebView2.
  echo.
  pause
  exit /b 1
)

rem ---------- 4. artifacts ----------
echo.
echo ==== Build complete ====
if exist "dist\win-unpacked\Wexora.exe" (
  echo   portable : dist\win-unpacked\Wexora.exe
)
for %%f in ("dist\Wexora Setup *.exe") do (
  echo   installer: %%~nxf
)
echo.
echo   Double-click the installer to install; then launch from the Start menu.
echo.
pause
endlocal
exit /b 0
