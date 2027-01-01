@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
set "runtime=%LOCALAPPDATA%\nvm\v22.17.1\node.exe"
if not exist "%runtime%" set "runtime=node.exe"
"%runtime%" vpsTest.mjs --run
set "result=%errorlevel%"
popd
pause
exit /b %result%
