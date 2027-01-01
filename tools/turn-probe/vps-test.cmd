@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
set "runtime=%LOCALAPPDATA%\nvm\v22.17.1\node.exe"
if not exist "%runtime%" set "runtime=node.exe"
set "mode=--run"
if "%~1"=="--limit" set "mode=--limit"
"%runtime%" vpsTest.mjs %mode%
set "result=%errorlevel%"
popd
pause
exit /b %result%
