@echo off
setlocal
set "mode="
if not "%~2"=="" exit /b 1
if "%~1"=="" set "mode=--run"
if "%~1"=="--run" set "mode=--run"
if "%~1"=="--limit" set "mode=--limit"
if "%~1"=="--steady" set "mode=--steady"
if not defined mode exit /b 1
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
set "runtime=%LOCALAPPDATA%\nvm\v22.17.1\node.exe"
if not exist "%runtime%" set "runtime=node.exe"
"%runtime%" vpsTest.mjs %mode%
set "result=%errorlevel%"
popd
pause
exit /b %result%
